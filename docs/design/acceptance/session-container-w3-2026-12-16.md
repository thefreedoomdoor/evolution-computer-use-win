# Session 容器 W3-Integrator 最终验收记录 — 2026-12-16

- 任务：w3-int（tree-1b27b447296ac907，Session 容器多通道执行引擎四波次实施 · W3 最终合流与发布前验收）
- 结论：W3 合流与发布前验收完成，四门禁通过：npm run typecheck 0、npm run build 0、npm test 670 tests / 668 pass / 0 fail / 2 skipped / 40059.5683 ms、git diff --check 0（无输出）。未 commit、未 push。
- **仍 BLOCKED（如实记录）**：真机交互桌面 session E2E 与 UAC 修复路径 — 本机 probeSessionEnv（2026-12-16 17:34/18:52）为 status=needs-restart、ready=false、rebootPending=true、isAdministrator=false；需要用户重启 Windows 并以管理员确认 UAC 才能继续。未重启、未提权、未投真实桌面输入。
- 范围边界（不得写成已接通）：W3-B 的共享内存帧桥/控制器（src/desktop/sessionPreview.ts、scripts/child-session-frame-bridge.ps1）已独立测试通过，但本波没有接入 session 生命周期；wcu-session-netfx.dll 已构建并随包，但本轮只在 win32 helper 接了快路径，session host 未接。

## 1. W3 合流接线

### A. 原生 DLL 快路径（architecture §4.3）

- scripts/native-loader.ps1:29 的合法 helper 名白名单扩为 `^(native|ocr|clipboard|takeover|win32|session)$`（仍只允许这些 basename，且 `entry.file` 必须等于 `wcu-<name>-netfx.dll`；manifest sourceHash 与 DLL SHA-256 双校验不变）。
- src/desktop/win32.ps1:1033-1048 在 C# 源串后：dot-source scripts/native-loader.ps1，调用 `Import-PackagedHelper -Name win32 -Source $win32Source -Root <scripts>`；`$precompiled` 为 false 时仍走原来的 `Add-Type -TypeDefinition $win32Source ...`。
- 回退条件：源码 hash 变了（sourceHash 不等）、manifest/DLL 缺失、DLL SHA-256 不符、路径是 reparse point、manifest 字段不合法，以及环境变量 `WCU_DISABLE_PRECOMPILED=1`（native-loader.ps1:13）。catch 写 `Precompiled win32 unavailable: ... Falling back to source.` 后继续源编译。`WCU_BACKEND_TRACE=1` 成功时 stderr 打 `precompiled=win32`。
- 已实测：`scripts/build-native.ps1 -Check` exit 0（win32 与 session 的 sourceHash/DLL SHA-256 都通过；manifest 已登记 session，虽未接入加载）；真实 win32 helper 冷启动可 work：nativeLoader.test 的冷启动对比仅记录不计阈值 — precompiled Load=13.54 ms，Add-Type source compile=699.85 ms，ratio=51.69x；早前手动三轮整子进程冷启动 2180/1866/1896 ms（precompiled）vs 2591/1971/2007 ms（WCU_DISABLE_PRECOMPILED=1 源编译），同样能看到快路径生效。
- 未做：child-session-host.ps1 的 session 加载处没有接 wcu-session-netfx.dll（本轮边界；见 §4）。

### B. trace / CLI（§6.3）

- src/trace/index.ts 增加 `export * from './visualDiff.ts';` 与 `export * from './distill.ts';`（原 codec/cas/archive 不变）。
- src/audit.ts 新增导出 `VisualDiffRecord` 和 `recordVisualDiff(auditRoot, frames, {keyframeInterval?, persist?})`：buildVisualDiff → verifyVisualDiff →（persist 时 persistVisualDiff）→ visualizeDiffManifest；返回 timeline、无像素 manifest、stored blobs。
- src/cli.ts 在 HELP 与分发里新增 `trace distill`（`distillProcedure` 把某天轨迹蒸馏为 procedure 草稿 JSON）与 `trace visual`（读 RGBA 帧目录 → build/verify → 可选 persist → 输出无像素 manifest；`--step N --out F` 用 reconstructVisualFrame 写回 RGBA）；新增选项 `--where desktop|screen|session`、`--session <id>`、`--tool <名字>`、`--frames <目录>`、`--width`、`--height`、`--interval`、`--step`、`--out`、`--persist`；帮助文本同步。
- readTraceText 改为 createReadStream + .gz 时 pipe(createGunzip) + createInterface 逐行流式读取（不 readFile 整文件）；trace export 的 jsonl/md 行为与旧 audit-*.jsonl 兼容性保持（既有 traceCodec / sessionContainerWiring 测试通过）。

### C. session 回放接线

- src/tools.ts:36 ToolsDeps 新增 `session?: Pick<Desktop,'act'> & { about?(): ... }`；:162-164 `withWindow` 对 where === 'session' 也记录窗口指纹并从 deps.session 取 live；runStored 的 live 选择加 `where === 'session' ? deps.session`。
- session 专用拒绝文案：缺 session 时 `X 是在子会话容器里做的操作（session 模式），要请用户把桌面控制切到 session 模式并等子会话就绪`；confirm 门沿用 `procedure.where !== undefined`，对 session 同样生效；窗口指纹守卫沿用 procedures/run.ts 的 `hands.about()`。
- src/computer.ts:318 的 computerTools 依赖注入同时传 `desktop: sessionUse.desktop` 与 `session: sessionUse.desktop`（session 模式时），screen/desktop 语义不变。
- 测试：tests/desktopProcedure.test.ts 同步 session 的 confirm 拒绝场景（原 fixture 改 `{session: blocked, desktop: hands()}`），W3-C 的 session 回放/窗口不符/缺 confirm 用例继续通过；tests/wave3Integration.test.ts 新增 8 例，覆盖 recordVisualDiff、trace distill/visual 与 session control 桥。

### D. UI（plugin/lib/client.js，纯 JS 无构建）与跨进程控制桥

- plugin/lib/client.js 新增 SessionPanel 与四模式卡片（off/background/session/foreground，含 session 说明）：GET /session/status 展示诊断（ready/needs-repair/needs-restart/blocked 中文标签与 findings/guidance）；「一键修复」先在页内 alertdialog 确认，再 POST /session/repair 带 confirm:true（可按当前帧率带 frameRate）；帧率 0/30/60/120 与预览开关一致地 POST /session/preview {visible}，停止按钮 POST /session/stop {confirm:true}；UAC 取消/失败按 routes 返回的 message 显示。纯 JS，node --check exit 0；未引入依赖、未改 lib/。
- 跨进程控制桥（新增 src/desktop/sessionControl.ts，188 行）：只绑 127.0.0.1 随机端口，32 字节随机 token 的 Authorization Bearer（sha256 timingSafeEqual）校验，64KB body 上限；startSession 成功后在 src/computer.ts:252 启动，stopSession/stop/halt 时关闭；描述符 session-control.json 原子写入 dataDir，close 时只按 token 匹配才删。
- plugin/lib/routes.js: sessionControlOf 改为 async，先看 opts.sessionControl（W2 测试注入优先），否则动态 import ../../lib/desktop/sessionControl.js 的 resolveSessionControl({dataDir})；保留 sameOrigin 403、POST-only 405、visible 布尔、stop 的 confirm===true（服务端再次校验）、not-running/invalid-state 原有文案。
- 测试：tests/wave3Integration.test.ts 覆盖真实桥接（preview/stop 经 HTTP 到 fake session control）、死 pid / token 错 / 缺 confirm / 无会话 not-running / 跨站 403；既有 tests/sessionWiringIntegration.test.ts 的 routes 注入用例不变。

### E. 文档

- docs/design/appearance.md：app-policy 模式句加入 session；新增 `## Trace files and visual diff blobs (written by the server)` 段（trace-*.trc/.trc.gz、shots/blobs/<sha256-16>.rgba、session-control.json）；既有 audit-YYYY-MM-DD.jsonl 与 audit-live.tsv 契约未破坏。
- README.md / README.en.md：同步四模式（off/background/session/foreground）与设置页 session 面板、环境探测/修复、预览与停止；trace export/distill/visual 命令与选项；win32 DLL 快路径与回退；测试数 670/668/2 与 changelog（未发布）。明确写 session 真机仍 BLOCKED、wcu-session-netfx 未接。

## 2. 改动的文件与 numstat（整个未提交工作树，包含 W0–W3）

完整 `git diff --numstat` 存于 `evidence/session-container/w3-git-diff-numstat-2026-12-16.txt`，status 在 `w3-git-status-2026-12-16.txt`。W3-Integrator 直接相关行的 numstat：

| 文件 | + | - |
| --- | ---: | ---: |
| src/desktop/win32.ps1 | 88 | 4 |
| src/audit.ts | 202 | 44 |
| src/cli.ts | 182 | 8 |
| plugin/lib/client.js | 131 | 2 |
| docs/design/appearance.md | 21 | 3 |
| README.md | 36 | 13 |
| README.en.md | 35 | 13 |
| scripts/native-loader.ps1 | 1 | 1 |
| src/tools.ts | 22 | 16 |
| src/computer.ts | 221 | 18 |
| tests/desktopProcedure.test.ts | 44 | 1 |

新增（untracked，不在 git diff numstat）：src/desktop/sessionControl.ts 188 行、tests/wave3Integration.test.ts 249 行、src/trace/index.ts 5 行；tests/nativeLoader.test.ts 444 行。另有 W0–W3 其它新增文件（src/desktop/session*.ts、src/trace/*、scripts/child-session-*.ps1、scripts/build-native.ps1、scripts/native/*.dll、tests/session*.test.ts 等）与 docs 验收/证据文件；工作树还含一处非本任务遗留的 `%SystemDrive%/` 目录（未改动）。

## 3. 门禁与测试计数

1) `npm run typecheck` exit 0；2) `npm run build` exit 0；3) `npm test` exit 0：670 tests / 668 pass / 0 fail / 0 cancelled / 2 skipped / 0 todo / duration_ms 40059.5683（完整日志 （日志证据 `npm-test-full-w3-2026-12-16.log` 已清理）；4) `git diff --check` exit 0 无输出。汇总文件 `gate-results-w3-2026-12-16.md`。
- 基线（W2 后）612/610/0/2 → 最终 670/668/0/2（+58 tests +58 pass）。
- 首次全量（22:03）exit 1：669/665/2 fail/2 skipped/39056.7479 ms。两个 fail：(a) tests/nativeLoader.test.ts:228 的旧白名单断言（生产白名单本来就是 W3 要扩，测试已同步；单 suite 17/17）；(b) tests/desktopUia.test.ts:18 在并发全量下 fixture 偶发退出 1（15228 ms），单文件复跑 1/1 pass/10846.35 ms，不改代码。之后全量复跑为上面的全绿。
- 专项复跑（16 个 session/trace/native/desktop 相关文件）exit 0：264 tests / 264 pass / 0 fail / 0 skipped / duration_ms 36531.242（日志证据 `w3-specialty-tests-2026-12-16.log` 已清理）。
- 其它检查：node --check plugin/lib/client.js exit 0；7 个 W3 改/新增 .ps1 的 PowerShell AST errors=0、非 ASCII bytes=0（`w3-ps1-ast-check-2026-12-16.txt`；repo 全量 28 个 .ps1 中 9 个既有文件非 ASCII，全部未改且 AST 0）。

## 4. 真机压测与实测数值

均用临时目录（`mkdtemp` / EVOCU_* 无需）不触碰 `~/.evolution-computer-use`。可复现脚本 `evidence/session-container/w3-stress-measure-2026-12-16.mjs`，原始输出 `w3-stress-2026-12-16.json`（node v24.21.0, win32）。

### 4.1 trace 压缩比与复原（2000 步合成轨迹）

| 样本 | jsonl bytes | .trc bytes | .trc.gz bytes | jsonl→trc | jsonl→gz | decode 往返逐字段相等 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 高重复（重复上下文） | 855728 | 213067 | 5294 | 4.02x | 161.64x | true |
| 内容多样（2000 条） | 929158 | 286497 | 32513 | 3.24x | 28.58x | true |

- 高重复样本 encode 16.0 ms / decode 8.8 ms；gzip 解压等于原 .trc（true）；archiveTraceSegment 对 213067 字节段压到 5294 字节（ratio 40.25，steps 2000）。
- 压缩比强烈依赖内容重复度：高重复 161.64x，内容多样仅 28.58x（略低于 architecture 提的 30–80x 量级下限）；30–80x 不能当作对任意轨迹的承诺。100% 复原（decode 往返 deepEqual true）成立。

### 4.2 长跑内存（createAudit 12000 条记录，每步 gc 后采样）

- heapUsed: 5762 → 5968 → 5989 → 5998 → 6015 → 6010 → 6009 KiB（start 5762 / end 6009 / max 6015 / delta +247 KiB）
- rss: 79716 → 80284 → 80552 → 80588 → 80528 → 80512 → 80424 KiB（同量级波动）
- 12000 条后落盘 6 个 .trc.gz 共 186352 字节（6 次归档 + 1 个当前段）；无明显持续增长。

### 4.3 冷启动（nativeLoader suite 内测量）

- precompiled Load=13.54 ms vs Add-Type source compile=699.85 ms = 51.69x（只看加载/编译段，不是整进程时长；测试只记录不设阈值）。整子进程手动 3 轮 ~1.9–2.2 s（precompiled）对 ~2.0–2.6 s（源编译），包含 node/子进程启动。

## 5. BLOCKED / 未验证（不写成通过）

1. **真机交互桌面 session E2E**：BLOCKED。probeSessionEnv 为 needs-restart、ready=false、rebootPending=true、isAdministrator=false；未重启 Windows、未提权，所以没做交互桌面真实 session 的点击/输入/窗口任务。
2. **UAC 修复路径（/session/repair confirm:true → 提权）**：BLOCKED，同上；仅做了 routes/接口/前端确认交互与错误文案的单测，没有真机成功/取消 UAC 的实测。
3. **共享内存帧桥与预览控制器**：W3-B 独立测试通过（tests/sessionFrameBuffer.test.ts 26/26），但未接入 session 生命周期（本波 lead 认可的边界）；wcu-session-netfx.dll 已 build/随包，但 session host 加载路径未接快路径。均记为下一阶段接口，不算已接通。
4. **设置页 UI 实际浏览器刷新后点击**：未在真机 DSH 页面实测（session 实机条件 BLOCKED）；已做 node --check 与 routes/模拟 sessionControl 的单测。
5. 未 commit / 未 push。

## 6. 遗留风险

- session 真机 E2E 只能在用户重启且同意 UAC 后复验；当前 unable to claim real desktop readiness。
- shared memory frame bridge/preview controller 与 wcu-session-netfx.dll 未接到生命周期，需下一阶段接；不要把它们当已交付的实时预览能力。
- 全量首次测试出现的 desktopUia 并发偶发超时为历史已知 flake（W2 也记录过 computerCdp 类），本次单文件复跑通过；后续全量仍可能偶发。
- 工作树里另有未跟踪 `%SystemDrive%/` 目录（非本任务产物）；没有改动，留给 lead 处理。

## 7. 证据文件（docs/design/acceptance/evidence/session-container/）

- gate-results-w3-2026-12-16.md（四门禁原文与首次 flake 说明）
- （日志证据 `npm-test-full-w3-2026-12-16.log` 已清理；670/668/0/2 全量日志）
- （日志证据 `w3-specialty-tests-2026-12-16.log` 已清理；16 文件 264/264）
- w3-stress-2026-12-16.json / w3-stress-measure-2026-12-16.mjs（压缩比+复原+内存）
- w3-ps1-ast-check-2026-12-16.txt、w3-git-diff-numstat-2026-12-16.txt、w3-git-status-2026-12-16.txt
- 之前 W2 的 gate-results-2026-12-16.md / probe-session-env-*.json 仍在（npm-test-full-2026-12-16.log 日志证据已清理）。
