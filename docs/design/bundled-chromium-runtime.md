# 内置 Chromium 运行时契约

`page_*` 用的浏览器不是用户日常的 Edge/Chrome，而是随包附带的 `chromium-headless-shell`。本文写定它的固定版本、来源、哈希校验、独立 profile、进程生命周期、策略与清理。实现见 `src/browser/runtime.ts`、`src/browser/browser.ts`、`src/browser/edge.ts` 与 `scripts/fetch-chromium.mjs`。本文是设计契约，不含验收数据；标注「待补」的条目是尚未落地的部分。

## 1. 总则

- `page_*` 一律走内置 Chromium 无头 shell（CDP）与独立 profile；不打开、不触碰用户日常浏览器。
- 系统 Edge/Chrome 只在显式兜底时使用：只有设置了环境变量 `EVOCU_BROWSER_ALLOW_SYSTEM=1`（或测试/嵌入方注入 `allowSystemFallback: true`），且内置运行时不可用时，才去找系统浏览器。没有这个开关时，内置缺失必须明确失败（附 code/detail/hint），不能悄悄回退。
- 系统候选查找顺序（仅兜底路径，`src/browser/edge.ts` `browserCandidates`）：`%ProgramFiles(x86)%` → `%ProgramFiles%` → `%LOCALAPPDATA%` 下的 `Microsoft\Edge\Application\msedge.exe`，然后同一顺序下的 `Google\Chrome\Application\chrome.exe`。
- 运行时口径是 **Node 唯一主运行时 + 受管 Chromium 子进程**（另加本机 helper 进程）。

## 2. 固定版本、来源与哈希

| 项 | 值 |
| --- | --- |
| 名称 | chromium-headless-shell（Google Chrome for Testing 的 chrome-headless-shell） |
| 版本 | 159.0.8154.112 |
| revision | 1739869 |
| 平台 | win64（Windows x64） |
| 来源 URL | https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.112/win64/chrome-headless-shell-win64.zip |
| 版本元数据 | https://googlechromelabs.github.io/chrome-for-testing/159.0.8154.112.json |
| 压缩包名 | chrome-headless-shell-win64.zip |
| 压缩包 SHA-256 | 7ad3b156ffc0c19e6cb6ecb2767c00b4d97496425d1792688e1a98bed58e8ccd |
| 入口相对路径 | win64-159.0.8154.112/chrome-headless-shell-win64/chrome-headless-shell.exe |
| 入口 SHA-256 | 3447dd83b710b350a045daa0590ad126d1923840b6907d3e19b4965982e20c41 |

- 这些常量固定在 `scripts/fetch-chromium.mjs` 的 `VERSION` / `REVISION` / `ARCHIVE_SHA256` / `ENTRY_SHA256` / `SOURCE_URL`。升级版本必须显式改这些常量、重新下载、重新算哈希并写新 manifest，不能跟远端 latest 自动漂移。
- 包内裁剪（manifest.trimmed）：只保留 en-US.pak 与 zh-CN.pak 两个 locale，移除 hyphen-data 与 resources/accessibility。裁剪记录属于发布信息，必须随版本更新。
- 安装：`node scripts/fetch-chromium.mjs`（有本地 zip 用本地，否则下载）→ 校验 → 解压 → 写 manifest；`--verify` 只校验已装 manifest 与入口 SHA-256（不联网、不写盘）；`--force` 从官方 URL 重下重解；`--zip <path>` 用指定 zip（仍校验）。下载缓存默认 `artifacts/chromium-download/chrome-headless-shell-win64.zip`，可用 `EVOCU_CHROMIUM_ZIP` 覆盖。
- 目录：默认 `<packageRoot>/vendor/chromium`（`EVOCU_CHROMIUM_ROOT` 可改，供测试/部署）。结构：`manifest.json`、`LICENSE.headless_shell`、`SBOM.json`、`NOTICE.md`、`win64-159.0.8154.112/chrome-headless-shell-win64/chrome-headless-shell.exe`。

### manifest 必填字段（`parseRuntimeManifest`）

`schema` 必须为 1，`name` 必须为 `chromium-headless-shell`，`platform` 必须为 `win64`；`version`、`entry`、`sourceUrl`、`license`、`sbom` 必须是非空字符串；`entrySha256`、`archiveSha256` 必须是 64 位十六进制；可选的 `headedEntry` 与 `headedEntrySha256` 必须成对。`entry` 解析后必须仍在运行时根目录内（拒绝 `..` 与绝对路径），否则 `BROWSER_RUNTIME_MANIFEST_INVALID`。

### SHA-256 校验

- `runtimeStatus()` 检查 manifest 存在、JSON 与字段合法、entry 存在。
- `verifyBundledRuntime()` 对入口文件算 SHA-256（`sha256File`），与 `manifest.entrySha256` 不区分大小写比较；结果按文件的 `size:mtimeMs` 缓存在进程内，`force` 可强制重算；不一致抛 `BROWSER_RUNTIME_HASH_MISMATCH`（消息含期望值、实际值与修复提示）。
- `scripts/fetch-chromium.mjs --verify` 还拿常量对照 manifest：`schema`/`name`/`platform`/`version`/`sourceUrl`/`archiveSha256`/`entrySha256`，并确认 `license`、`sbom` 指向的文件存在。
- 错误码见表 8。

## 3. 独立 profile 与磁盘布局

- 默认 profile 目录 `<dataDir>/browser`（`computer.ts`：`profileDir ?? join(dataDir, 'browser')`；CLI/插件默认 dataDir 为 `~/.evolution-computer-use`）。可用 `profileDir` 单独指定，多个 Agent 各用各的。
- 永远不读、不写、不启动用户日常 Edge/Chrome 的 profile。
- profile 里的运行文件：
  - `.evocu-profile`：受管标记，内容 `{ managedBy: 'evolution-computer-use-win', createdAt }`；不存在时创建。
  - `runtime.pid`：最近一次拉起的 Chromium 主进程 PID（best effort 写入）。
  - `DevToolsActivePort`：Chromium 自己写的调试端口（配合 `--remote-debugging-port=0`，只绑定本机回环）。
- profile 会保留专用浏览器的登录态（cookie），这是功能而不是缓存泄漏。

## 4. 进程生命周期、崩溃恢复与孤儿清理

1. 首次需要浏览器时 `verifyBundledRuntime()` 通过，然后 `launchBundledBrowser(binary, profileDir)`。
2. mkdir profile → 补 `.evocu-profile` → `cleanupOrphanRuntime(profileDir)`（清上次崩溃残留）→ 删旧 `DevToolsActivePort`。
3. `spawn(binary, args, { detached: true, stdio: 'ignore', windowsHide: true })` 后 `unref()`，写 `runtime.pid`。
4. 每 100ms 读 `DevToolsActivePort`，最多 `launchTimeoutMs`（默认 20000ms）；child error → `BROWSER_RUNTIME_START_FAILED`；提前退出 → 同码；超时 → `BROWSER_RUNTIME_START_TIMEOUT`。失败都会先 `killOwnedRuntime(profileDir)`。
5. 拿到端口后 `configureBrowserPolicy(port)`（默认 10000ms 超时）；失败也 kill 并抛 `BROWSER_POLICY_FAILED`。
6. 所有 page_* 操作走 `createQueue('浏览器', { limit: 8, timeoutMs: taskTimeoutMs })`，串行，不并发碰同一页面。

### 只杀自己的进程

`killOwnedRuntime(profileDir)` 读 `runtime.pid`，仅当 `isOwnedProcess(pid, profileDir)` 为真才 `taskkill /PID <pid> /T /F`（15000ms 超时）：用 `Get-CimInstance Win32_Process` 查同一 PID，命令行必须包含 `--user-data-dir=<profileDir>`（PowerShell 10000ms 超时）。不是自己的进程一律不杀。随后删 `runtime.pid`。`cleanupOrphanRuntime(profileDir)` = 有 profile 时 killOwnedRuntime + 删 DevToolsActivePort。

### 崩溃恢复、接管与清理

- 正常 `stop()` 只丢 CDP 连接，不杀受管浏览器：下一次走 `runningPort(profileDir)`，读 `DevToolsActivePort` 接管还活着的浏览器（adoption）。
- `runningPort` 把 mtime 超过 30 秒且没人应答的端口文件视为陈旧并删掉；新写的保留（可能还在启动）。
- 浏览器进程真的没了：当前调用明确报错（浏览器没打开）；下一次 `page_*` 会重新走清理 + 启动链路，不静默伪装成功。
- `dispose()`：停止队列、丢弃主连接，并 `cleanupOrphanRuntime(profileDir)`（插件退出/卸载用，不是普通 stop）。
- `cleanup()`：`cleanupRuntimeData(profileDir)` → cleanupOrphanRuntime → `safeRm(profileDir)`（可带 cacheDir）。`safeRm` 拒绝解析后只有 1 段的路径，用 `rmSync(..., { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })`；失败抛 `BROWSER_RUNTIME_CLEANUP_FAILED`。
- 卸载清理：`scripts/uninstall-cleanup.ps1 -Apply`（Inno 安装器的 `[UninstallRun]` 调用）按白名单清 `<DataDir>\browser`、`<DataDir>\browser-cache`、`<DataDir>\chromium-cache`、`<DataDir>\session-control.json`、`<DataDir>\session-preview-control.json`、`<DataDir>\owned-child-sessions.json`、`<DataDir>\*.pid`、`%TEMP%\evocu-l3`、`%TEMP%\ecusl-*`、`%TEMP%\evolution-cu-record-*`、`%TEMP%\evolution-cu-session-*.png`、`%TEMP%\evolution-cu-screen-*.png`、`%TEMP%\evolution-cu-desktop-*.png`、`%TEMP%\evolution-cu-selftest-*.txt`。不清理 procedures、audit、messages 等用户数据。默认预演（不加 `-Apply` 只打印 would remove）；`-DryRun` 强制预演；`-KillOrphan` 才结束 runtime.pid 指向且命令行带 `--user-data-dir=<DataDir>\browser` 的孤儿进程；拒绝根目录、过短路径和受保护目录，只清 DataDir/TempDir 的直接子项。详见 `distribution-readiness.md` 第 6 节。

## 5. 默认无头、启动参数与安全策略

`readBrowserPolicy(env)`（`src/browser/runtime.ts`）：

- `headless`：`EVOCU_BROWSER_HEADLESS !== '0'` → 默认 true。当前 manifest 只提供 chrome-headless-shell（本身就是无窗口 headless）；`headedEntry` 仅是给将来带窗口构建留的可选字段。
- `downloads: 'deny'`；`maxUploadBytes: 25 * 1024 * 1024`；`maxTabs: 8`；`taskTimeoutMs: 120000`；`launchTimeoutMs: 20000`。
- `proxy`：依次看 `EVOCU_BROWSER_PROXY` → `HTTPS_PROXY` → `HTTP_PROXY` → `ALL_PROXY` 第一个非空；必须以 `http://`、`https://`、`socks4://` 或 `socks5://` 开头且不含空白/引号，否则 `BROWSER_POLICY_INVALID`。合法时传 `--proxy-server=<...>` 并配 `--proxy-bypass-list=127.0.0.1;localhost;::1`。
- `ignoreCertificateErrors`：`EVOCU_BROWSER_IGNORE_CERT_ERRORS === '1'` → 加 `--ignore-certificate-errors`；默认 false（严格校验证书）。这是诊断/企业代理的显式开关，默认不开。

`bundledLaunchArgs(profileDir, policy)` 的固定参数（按组）：

- 独立 profile / CDP：`--user-data-dir=<profileDir>`、`--remote-debugging-port=0`、`--no-first-run`、`--no-default-browser-check`、`--window-size=1280,900`、`--lang=zh-CN`。
- 关遥测、同步、扩展、自动更新：`--disable-background-networking`、`--disable-component-update`、`--disable-sync`、`--disable-extensions`、`--disable-component-extensions-with-background-pages`、`--disable-default-apps`、`--disable-translate`、`--disable-background-mode`、`--disable-breakpad`、`--disable-crash-reporter`、`--disable-domain-reliability`、`--disable-client-side-phishing-detection`、`--no-pings`、`--disable-dev-shm-usage`、`--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,InterestFeedContentSuggestions,CalculateNativeWinOcclusion,PrivacySandboxSettings4`。
- 权限与媒体收紧：`--deny-permission-prompts`、`--mute-audio`、`--autoplay-policy=user-gesture-required`。
- 资源：`--renderer-process-limit=4`、`--disk-cache-size=52428800`（50 MiB）。
- 最后追加 `about:blank`。

**下载拒绝**：启动完成后通过浏览器级 CDP 发 `Browser.setDownloadBehavior { behavior: 'deny', eventsEnabled: false }`；发不出去就 `BROWSER_POLICY_FAILED` 并杀进程。没有下载目录。
**上传上限**：策略常量 `maxUploadBytes = 25 MiB (26214400)`。现状：page_* 还没有文件上传原语，这个上限目前只是契约常量、没有可执行的入口——不能声称已拦截（待补）。
**证书/代理**：见上。默认严格校验证书、无代理；两者都只能由显式环境变量打开。
**默认无头**：默认不带任何窗口；`EVOCU_BROWSER_HEADLESS=0` 只为将来的 `headedEntry` 预留，当前包不含 headed 入口。

## 6. 资源上限与超时一览

| 项 | 值 | 位置 |
| --- | --- | --- |
| 标签页上限 | 8（达到后报 [BROWSER_TAB_LIMIT]，先 page_close） | MAX_TABS / checkTabLimit |
| 上传上限 | 25 MiB（仅常量，无已有入口） | MAX_UPLOAD_BYTES / BrowserRuntimePolicy.maxUploadBytes |
| 单次页面任务超时 | 120000 ms（队列超时；文案提示可能已发出，先看页面） | DEFAULT_TASK_TIMEOUT_MS |
| 启动超时 | 20000 ms（每 100ms 轮询 DevToolsActivePort） | DEFAULT_LAUNCH_TIMEOUT_MS |
| 策略端点超时 | 10000 ms（/json/version 与 CDP 连接） | configureBrowserPolicy |
| 浏览器队列等待上限 | limit 8（超过报「排队的操作太多了」）；始终一次一个 | createQueue('浏览器') |
| 渲染进程数 | --renderer-process-limit=4 | bundledLaunchArgs |
| 磁盘缓存 | --disk-cache-size=52428800（50 MiB） | bundledLaunchArgs |
| 窗口大小 | 1280x900 | bundledLaunchArgs |
| 杀进程超时 | taskkill 15000 ms；isOwnedProcess PowerShell 10000 ms | killOwnedRuntime / isOwnedProcess |

没有硬内存上限（只有 renderer 进程数与磁盘缓存的约束）；不要宣称有内存配额或沙箱隔离（待补）。

## 7. 平台

- 仅 win32 / x64：`runtimeStatus` 对其它 platform/arch 返回 `state='unsupported'`、`code=BROWSER_RUNTIME_UNSUPPORTED`，hint 明说只支持 Windows x64、ARM64 运行时尚未随包提供。
- ARM64 后置，见 `distribution-readiness.md`。

## 8. 错误码（BrowserRuntimeCode）

| 码 | 含义 |
| --- | --- |
| BROWSER_RUNTIME_MISSING | 找不到 vendor/chromium/manifest.json |
| BROWSER_RUNTIME_UNSUPPORTED | 非 win32/x64 |
| BROWSER_RUNTIME_MANIFEST_INVALID | manifest JSON/schema 缺字段，或 entry 跑出根目录 |
| BROWSER_RUNTIME_BINARY_MISSING | manifest.entry 指向的文件不存在 |
| BROWSER_RUNTIME_HASH_MISMATCH | entry 的 SHA-256 与 manifest 不符 |
| BROWSER_RUNTIME_START_FAILED | spawn 失败或浏览器提前退出 |
| BROWSER_RUNTIME_START_TIMEOUT | 20s 内没有 DevToolsActivePort |
| BROWSER_POLICY_INVALID | 代理地址格式不合法 |
| BROWSER_POLICY_FAILED | 连不上策略端点 / 没有 browser ws / setDownloadBehavior 失败 |
| BROWSER_RUNTIME_CLEANUP_FAILED | 清理路径过短或 rm 失败 |

错误消息格式为 `[CODE] 详情`；message 与 hint 是给调用者/模型的对外契约。`RuntimeStatus.state`：ready / missing / corrupt / unsupported；`source`：bundled / system / null。

## 9. 系统浏览器 fallback（仅显式）

- 开关只有两处：环境变量 `EVOCU_BROWSER_ALLOW_SYSTEM === '1'`，或 `deps.allowSystemFallback`。
- 即使允许，只有内置 `runtimeStatus.state !== 'ready'` 且 `findBrowser` 找得到系统浏览器才走 system；内置 ready 永远优先内置。
- fallback 仍走同一 profileDir（独立 profile）、同一队列与策略；`status()` 的 source 标为 `system`。找不到时错误是「这台电脑上找不到 Edge 或 Chrome」。
- 不开开关时，缺失/损坏只返回 BUNDLED 错误 + hint（如 `node scripts/fetch-chromium.mjs --verify`），绝不静默用系统浏览器。

## 10. 模块按需加载

- 工具层：MCP 默认 `EVOCU_LAZY_TOOLS=1`（插件 lazyTools 默认开，配置 lazyTools=false 才关；CLI 同 `--lazy-tools`）。首轮 tools/list 只出 `computer_use` 与 `desktop_mode`，调用 `computer_use` 后通过 expandOn 加载全部工具（含 page_*）。这是省上下文，不是安全边界。
- 运行时：启动进程/读 runtime status 是惰性的。`createBrowser` 创建时不读文件、不算哈希、不启动子进程；第一次真正需要浏览器（page_*）才走 runtimeStatus → verifyBundledRuntime → launchBundledBrowser。没有 page_* 调用就没有 Chromium 进程。
- `readBrowserPolicy` 在 createBrowser 时读一次 env（非法代理当场抛 BROWSER_POLICY_INVALID），不启动任何进程。

## 11. 明确未做 / 待补

- 文件上传上限只是常量，没有上传入口可测。
- 无硬内存上限；只有 renderer 进程数与磁盘缓存约束。
- 安装器、签名、SBOM 细节见 `distribution-readiness.md`。
- 本文件不含任何已跑验收数据；需要实测时另写 `docs/design/acceptance/`。
