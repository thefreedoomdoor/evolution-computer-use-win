# 设置页「电脑操作模式」保存不生效修复验收（2026-12-19）

- 分支：`feat/session-container`（未提交）
- 基线：`90fed9d fix(session): preview confirmation dialog, preview-only session and session routing fixes`
- 任务卡 v12 的 G1（quote m25380）：「设置根本没有被正确保存，每次重新进入设置界面还是默认后台模式」
- 范围：只改设置页保存模式的启动读取链路和回归测试，未回退其它未提交改动。

## 1. 根因

设置页的 `POST /set` 把用户选的模式写进 dataDir 的 `desktop-mode.json`，`GET /read` 也优先读这个文件（`plugin/lib/routes.js` 的 `readFileMode/currentMode`）。但 DSH 每次启动会让插件把 profile 配置里的 `desktopMode` 作为 CLI 的 `--desktop` 传进来（`src/plugin.ts` 的 bridgeConfig；当前配置是 `background`）。`src/cli.ts:283` 原来直接 `const mode = options.desktop as DesktopMode`，并在 `:288` 调 `computer.setDesktopMode(mode)`；`setDesktopMode` 内的 `rememberDesktopMode()` 把当前实际模式写回同一个 `desktop-mode.json`。于是每次 DSH 启动都会把用户上次保存的选择覆写成 `background`，重进设置页只能读到 background。

证据：`C:\Users\freezingcold\.evolution-computer-use\desktop-mode.json` 的 mtime 是 `2026-12-19T05:17:24.140Z`（与 DSH 启动同一时刻），内容 `{"desktopMode":"background"}`；同一时间的 Win32_Process 命令行里有 `--desktop background`。

## 2. 修复

1. 新增 `src/desktop/modeFile.ts`（28 行）：`desktopModeFilePath(dataDir)`、`readSavedDesktopMode(dataDir): DesktopMode | undefined`（读文件、去 BOM、JSON.parse、isDesktopMode 校验；缺失/坏 JSON/未知值返回 undefined）、`startupDesktopMode(dataDir, requested)`：有保存值就用保存值，否则用 `--desktop` 的 requested。
2. `src/cli.ts:283` 改为 `const mode = startupDesktopMode(options.data, options.desktop as DesktopMode);`（上方两行注释说明设置页选择优先）。`src/cli.ts:316` 用 `desktopModeFilePath(options.data)` 取轮询文件；`:319-320` 先用 `readFileSync` 填充 `lastModeText`，避免首个 800ms tick 又把文件按旧值写回。轮询逻辑未改。
3. 设置页的读写路由未改：`POST /set` 写文件仍是保存入口，`GET /read` 重新进入设置页时返回保存值。

## 3. 测试与门禁

- `tests/desktopMode.test.ts` 新增 1 例（line 169 起）：「at startup the settings page saved mode wins over the --desktop flag and a missing or broken file falls back to it」：缺文件→requested、保存 session→session、BOM、保存 off、未知值→undefined/回退、坏 JSON→回退。
- `tests/pluginRoutes.test.ts` 新增 1 例：「a desktop mode saved from the settings page survives the next start even though the plugin passes --desktop background」：`POST /set {desktopMode:'session'}` → `readSavedDesktopMode` 为 session → `startupDesktopMode(dataDir,'background')` 为 session → `GET /read` 的 desktopMode 为 session。
- 专项：`node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/pluginRoutes.test.ts tests/desktopMode.test.ts` → tests 25，pass 25，fail 0，duration 287.3436 ms，exit 0。
- 全量：`node --experimental-strip-types --disable-warning=ExperimentalWarning --test` → **751 tests / 749 pass / 0 fail / 2 skipped / 34915.8206 ms**，exit 0。
- `node node_modules/typescript/bin/tsc --noEmit` → exit 0（`npm run typecheck` 同命令；本会话 PATH 无 node 所以直接以 node 路径跑）。
- `node node_modules/typescript/bin/tsc -p tsconfig.build.json`（先 rmSync lib）→ exit 0。
- `git diff --check` → 无输出，exit 0。
- 改动：src/cli.ts 8+/2-、新 src/desktop/modeFile.ts、tests/desktopMode.test.ts 24+/2-、tests/pluginRoutes.test.ts 15+（另 PROJECT-CARDS.md 的 T7 是此前遗留未提交改动，不在本轮）。

## 4. 未验证项

- 未做真正的 DSH 设置页点击（本轮用 pluginRoutes 的同一路由 + startupDesktopMode 单测覆盖）；未重启真实 DSH 进程验证（启动路径读同一函数）。
- 证据文件：docs/design/acceptance/evidence/session-container/desktop-mode-save-2026-12-19/gate-results-2026-12-19.txt 与 npm-test-full-2026-12-19.txt。
