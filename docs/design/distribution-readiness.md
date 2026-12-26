# 分发准备契约（distribution readiness）

这份文件写下把 evolution-computer-use-win 连同内置 Chromium 交付出去之前，安装器、代码签名、权限说明、隐私声明、卸载清理、升级回滚、SBOM/许可证和 ARM64 的要求。它是**待办清单和对外口径**，不是验收记录。

状态记号：「现有」= 仓库里已有对应脚本或清单（只表示文件存在，**不代表已经跑过/通过**）；「待办」= 还没有实现。本文不引用任何已跑出来的数字。

## 1. 交付物

- npm 包（`package.json`）：「现有」`name: evolution-computer-use-win`、`version: 0.5.0`、`license: MIT`、`engines.node: >=22.16.0`、`bin: evolution-computer-use-win -> lib/cli.js`、`main: lib/index.js`。
  - 发布包要带上 `lib`、`scripts`、`plugin`、`src/desktop/win32.ps1`、`vendor/chromium/**`（manifest、LICENSE.headless_shell、SBOM.json、win64-159.0.8154.112/…）、`README.md`、`README.en.md`、`NOTICE.md`、`LICENSE`。
  - `package.json` 的 `files` 已列入 `vendor` 与三个分发脚本（`scripts/fetch-chromium.mjs`、`scripts/uninstall-cleanup.ps1`、`scripts/build-installer.ps1`）；也加了 npm scripts：`fetch:chromium`、`build:installer`、`cleanup:uninstall`（DryRun）。`vendor/chromium` 是本地准备出来的产物（未跟踪），发布物必须随包带上。
- 安装包：`scripts/build-installer.ps1` 生成 Inno Setup `.iss` 并（装了 ISCC 时）编译；`artifacts/installer` 是输出目录（不入库）。
- 运行时依赖：**Node 唯一主运行时 + 受管 Chromium 子进程**（另加本机 helper 进程）。没有其它运行时 npm 依赖（`devDependencies` 只列构建/测试用）。

## 2. 安装器（`scripts/build-installer.ps1`，现有）

- 用法：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-installer.ps1`；参数 `-Version`（默认读 `package.json` 的 version）、`-OutputDir`（默认 `artifacts/installer`）、`-IsccPath`、`-GenerateOnly`、`-PrintIss`。
- 生成 `artifacts/installer/evolution-computer-use-win-<version>.iss`；找得到 `ISCC.exe` 就调它编译；找不到会明确提示安装 Inno Setup 6 并以**退出码 2** 结束，`.iss` 仍留在磁盘。
- `.iss` 的固定设置：`AppId=evolution-computer-use-win`（同名升级由 Inno 识别）、`DefaultDirName={autopf}\evolution-computer-use-win`、`PrivilegesRequired=lowest`（默认按用户安装，不要求管理员）、`ArchitecturesAllowed=x64compatible`、`ArchitecturesInstallIn64BitMode=x64compatible`、`Compression=lzma2`、`OutputBaseFilename=evolution-computer-use-win-<version>-setup`。
- `[Files]` 包含：`lib/*`、`scripts/*`、`plugin/*`、`src/desktop/win32.ps1`、`vendor/chromium/*`、`README.md`、`README.en.md`、`NOTICE.md`、`LICENSE`、`package.json`。
- `[UninstallRun]` 调 `{app}\scripts\uninstall-cleanup.ps1 -Apply`（`runhidden waituntilterminated`）。
- 「待办」安装器还缺：Node >= 22.16 的预检与提示、`vendor/chromium/manifest.json` 与入口 SHA-256 的安装后自检（可调 `node scripts/fetch-chromium.mjs --verify`）、安装前停止旧版进程、卸载时是否带 `-KillOrphan`。以上规则是发布前契约；没有已跑验收记录。

## 3. 代码签名（待办）

- **现状：没有签名，也没有签名证书**。不要把构建产物写成「已签名」。
- 契约：发布用安装包（`.exe`）必须做 Authenticode 签名——SHA-256 摘要 + 可信时间戳，证书主体/发布者写进用户文档；发布页同时给 `SHA-256SUMS` 之类的校验值。
- 校验：`Get-AuthenticodeSignature <installer>` 应为 `Valid`，签名者与发布者一致。
- 私钥/证书口令不能进仓库、不能进 CI 日志；签名在发布者的受控环境完成。无签名构建只能用于本地开发，不得对外分发（SmartScreen 会警告）。
- 签名的范围不包括 PowerShell 脚本（脚本签名不现实），也不包括内置 Chromium（它用自己来源的 SHA-256 校验，见 `bundled-chromium-runtime.md`）。

## 4. 权限说明（对用户展示）

| 能力 | 默认权限 | 是否要 UAC | 说明 |
| --- | --- | --- | --- |
| 安装（默认） | 当前用户 | 否 | `PrivilegesRequired=lowest`，装到 `{autopf}`；不写系统级服务、不装驱动 |
| `page_*` 内置 Chromium | 当前用户 | 否 | 独立 profile `<dataDir>/browser`，不碰用户日常浏览器 |
| background / UIA | 当前用户（与 helper 同完整性） | 否 | 后台模式不改鼠标/焦点/剪贴板；与管理员程序不同级时打不通（`ELEVATED`） |
| session | 首次需用户同意后申请管理员权限 | 是（一次性授权，失败只影响当次） | 独立子会话，不占主桌面；环境修复可能要重启 Windows |
| foreground（L3） | 用户同意后申请管理员 helper | 是 + 每个动作的 L3 授权 | 整屏真实鼠标键盘；提示音 + 非抢焦点通知；15 秒超时默认拒绝 |

- 不自动提权、不长期保留管理员权限；离开前台程序/切换模式即停止 helper，`l3.clearGrants()` 清授权。
- 只读注册表查询；不修改系统设置；只写 `<dataDir>`（默认 `%USERPROFILE%\.evolution-computer-use`）与 `%TEMP%` 的临时文件。
- 所有代理/证书选项默认关闭，只有显式环境变量（`EVOCU_BROWSER_PROXY`、`EVOCU_BROWSER_IGNORE_CERT_ERRORS=1`）才打开。
- 权限说明要写清「为什么需要管理员」：session 的独立桌面要先创建/修复环境；foreground 的 helper 要以管理员身份才能碰到管理员窗口。

## 5. 隐私声明（对外口径）

- **数据全部在本地**：默认 `<dataDir>` = `%USERPROFILE%\.evolution-computer-use`。里面会有：`procedures/`（学会的操作）、`browser/`（专用浏览器独立 profile，含登录态 cookie）、`audit/`（审计记录与截图）、`messages.jsonl`（消息记录，逐行加密）、`app-policies.json`、外观/提示音设置等。`%TEMP%` 有 `evocu-l3` 等临时文件。
- **不采集遥测/使用统计**：本仓库没有把数据上送到项目服务器的代码；网络连接只发生在 agent 打开你给的网址（`page_*`）与你配置的代理。内置 Chromium 启动参数关闭后台联网、同步、组件更新、扩展、崩溃上报（`--disable-background-networking`、`--disable-sync`、`--disable-component-update`、`--disable-breakpad`、`--disable-crash-reporter`、`--disable-domain-reliability`、`--no-pings` 等，详见 `bundled-chromium-runtime.md`）。
- 审计的敏感字段按既有口径打码：键入文本只记长度不落明文；页面读取、信箱读取、页面脚本结果、剪贴板内容只记「已隐去」。截图可关、可限数量与体积；审计默认保留 7 天；`messages.jsonl` 超 16 MB 轮转。
- 用户查看/删除：文件都在用户目录；卸载清理**不会**删除 procedures、audit、messages 等用户数据，要彻底删除由用户手动删除 `<dataDir>`。
- 隐私声明里不得写「我们不会读你的网页」这类绝对话：产品会把页面的文字读给 agent 看，这正是功能；应写「数据留在本机、不向项目方上报」。

## 6. 卸载清理（`scripts/uninstall-cleanup.ps1`，现有）

- 默认：`$DataDir = %USERPROFILE%\.evolution-computer-use`，`$TempDir = [IO.Path]::GetTempPath()`；**不加 `-Apply` 只预演**（打印 `[dry-run] would remove ...`）；`-DryRun` 强制预演；`-Apply` 才删。
- 白名单（只清直接子项）：`<DataDir>\browser`、`<DataDir>\browser-cache`、`<DataDir>\chromium-cache`、`<DataDir>\session-control.json`、`<DataDir>\session-preview-control.json`、`<DataDir>\owned-child-sessions.json`、`<DataDir>\*.pid`、`%TEMP%\evocu-l3`、`%TEMP%\ecusl-*`、`%TEMP%\evolution-cu-record-*`、`%TEMP%\evolution-cu-session-*.png`、`%TEMP%\evolution-cu-screen-*.png`、`%TEMP%\evolution-cu-desktop-*.png`、`%TEMP%\evolution-cu-selftest-*.txt`。
- **不碰用户数据**：`procedures/`、`audit/`、`messages.jsonl` 等不在清理名单内。要彻底清掉只能用户手动删 `<dataDir>`（文档里要说明）。
- `-KillOrphan`：只结束 `runtime.pid` 指向且命令行含 `--user-data-dir=<DataDir>\browser` 的孤儿 Chromium 进程（先 `Get-CimInstance Win32_Process` 验证）；不加它只报告「发现残留」不结束。
- 安全护栏：拒绝根路径、过短路径、受保护目录（Windows/Program Files/ProgramData/用户目录等），只允许 `DataDir`/`TempDir` 的直接子项。
- 「待办」Inno `[UninstallRun]` 目前只带 `-Apply`，没带 `-KillOrphan`；是否让卸载默认杀孤儿要另行决定，不能默认把它写成可删一切。

## 7. 升级与回滚

- 版本号取 `package.json` 的 semver（当前 0.5.0）；Inno 的 `AppId` 固定 `evolution-computer-use-win` 以便同 AppId 覆盖升级；安装包名带版本 `evolution-computer-use-win-<version>-setup`。
- 升级前：停正在运行的 DSH/helper/受管 Chromium；备份 `<dataDir>`（至少 `app-policies.json` 与设置）。安装新版本后跑 `node scripts/fetch-chromium.mjs --verify` 与首次自测。
- 数据兼容：持久化数据要容忍旧版格式；任何迁移前先备份，迁移失败不能删除原数据。
- 回滚：保留上一版安装包，直接安装回上一版（同 `AppId`）；不要动 `<dataDir>`。若新版改过数据格式并导致旧版读不了，文档要说明先恢复备份。**不做自动升级，也不做自动回滚**；不要写成已支持。
- 待办：现在没有自动更新源、没有回滚校验、没有升级测试记录。

## 8. SBOM 与许可证

- `vendor/chromium/SBOM.json` 是 SPDX-2.3 清单，「现有」内容：`SPDXRef-ChromiumHeadlessShell`（version 159.0.8154.112，downloadLocation 为来源 URL，checksum 为入口 SHA-256 `3447…0c41`，purl `pkg:generic/chrome-headless-shell@159.0.8154.112`，licenseConcluded 为 BSD-3-Clause AND LGPL-2.1-or-later AND other third-party licenses，见 `LICENSE.headless_shell`）与 `SPDXRef-EvolutionComputerUseWin`（0.5.0，MIT）；关系 `DESCRIBES`。
- `vendor/chromium/LICENSE.headless_shell`（Chromium 的许可全文）与 `vendor/chromium/NOTICE.md`（来源 URL、版本、revision）随包；根目录 `LICENSE`（MIT，含并入项目的版权）、`NOTICE.md`（第三方来源）保留。
- 发布前要检查：每次换 Chromium 版本都要同时更新 `manifest.json` 的 `entrySha256`/`archiveSha256`/`sourceUrl`/`license`/`sbom` 与 SBOM；`node scripts/fetch-chromium.mjs --verify` 要确认 `license`/`sbom` 指向的文件存在；`SBOM.json` 的 `documentNamespace` 当前是 `example.invalid` 占位——发布前要换成真实命名空间（**待办**）。
- 打包物的 licenses 清单要包含 Chromium 的第三方许可；`package.json` 的 `license: MIT` 只覆盖本仓库自有代码，不能拿它代表 Chromium。

## 9. ARM64（后置）

- 本轮只支持 **Windows x64**。`runtimeStatus` 对 `platform !== 'win32'` 或 `arch !== 'x64'` 返回 `state:'unsupported'`、`code:BROWSER_RUNTIME_UNSUPPORTED`，并提示「当前内置 Chromium 只支持 Windows x64；ARM64 运行时尚未随包提供」。安装器 `ArchitecturesAllowed=x64compatible` 也拒绝 ARM64。
- **ARM64 后置**：本轮不承诺、不用 x64 模拟冒充支持；日后要做必须另发布 arm64 的 chrome-headless-shell、另算哈希与 manifest/SBOM、另跑安装/验收。不能写「ARM64 可用」。

## 10. 发布前检查（待执行，别写成已通过）

1. `node scripts/fetch-chromium.mjs --verify` 退出 0。
2. `npm run typecheck`、`npm run build`、`npm test` 通过并留日志。
3. `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-installer.ps1 -GenerateOnly` 生成 `.iss`；装了 Inno 后能编出 setup。
4. 干净 Windows 10/11 x64 上装 → 首跑自测（内置 Chromium 必过、浏览器 missing 是 failed 不是 skip、文档查看器 warning 不判失败）→ 卸载；`uninstall-cleanup.ps1` 先 dry-run 再 `-Apply`。
5. 签名、隐私声明、权限说明、SBOM/许可证、ARM64 口径逐项勾。
6. 验收证据写到 `docs/design/acceptance/<主题>-<日期>.md` + `evidence/`；**没跑过的不要写成通过**。
