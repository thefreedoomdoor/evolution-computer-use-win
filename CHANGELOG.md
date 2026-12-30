# Changelog

All notable changes to `evolution-computer-use-win` are documented in this file.

## 0.7.1 (2026-12-30)

### Added
- **Chromium on demand: npm package no longer ships the browser binary** (`package.json`, `plugin/lib/index.js`, `plugin/lib/routes.js`, `plugin/lib/client.js`, `scripts/fetch-chromium.mjs`):
  - The npm tarball excludes `vendor/chromium/win64-*` and keeps only `manifest.json`, `LICENSE.headless_shell`, `NOTICE.md`, and `SBOM.json`, keeping the package far below the 100 MB plugin-marketplace limit. The offline Inno installer (`scripts/build-installer.ps1`) still bundles Chromium.
  - On plugin apply (first start after install/update), if the bundled Chromium runtime is not installed and auto-download is enabled (default), `scripts/fetch-chromium.mjs` runs in the background. `EVOCU_BROWSER_AUTO_INSTALL=0` disables it; the preference is stored in `<dataDir>/browser-ui.json` (`autoInstall`, alongside `headed`).
  - `GET /plugin-status` now returns `browserInstall: { state: 'idle'|'running'|'done'|'failed', kind: ''|'auto'|'manual'|'remove', startedAt, finishedAt, message, output }` plus `autoInstall: boolean`.
  - Settings page 「状态检测 / 专用浏览器」 card: auto-download switch (`POST /browser/auto-install { enabled }`), uninstall button with second confirmation (`POST /browser/install { remove: true }`), live progress polling while running, and failure reason with retry; the existing install/verify button stays.
  - `scripts/fetch-chromium.mjs --remove` deletes `vendor/chromium/win64-*` (including `win64-*.staging-*` leftovers) and default download cache archives (`artifacts/chromium-download/`), keeping manifest/license/notice/SBOM; locked files fail with an explicit error. `--verify` / `--force` / `--zip` are unchanged.
  - After removal, `page_*` fails with the missing-runtime error (`BROWSER_RUNTIME_BINARY_MISSING`); reinstall via the settings button or `node scripts/fetch-chromium.mjs`. Auto-download does not loop on failure — retry manually or on the next start.

### Fixed (review round)
- **Child-session handoff & startup guard** (`scripts/child-session-launch.ps1`, `scripts/session-startup-guard.ps1`): named-pipe client validation now records a reason, `WaitForPipeDrain` is bounded by a timeout, and the handoff pipe variable no longer collides with the case-insensitive `$HandoffPipe` parameter; the startup guard matches targets by full path before querying `CommandLine` (avoids ~30s per-process CIM polling during logon) and records failed watch attempts.
- **Background input red line & L3** (`src/desktop/win32.ps1`, `src/desktop/desktop.ts`, `src/desktop/l3.ts`): UIA patterns without a safe background path are refused before invoking (`UiaRefusedException`), any foreground change is treated as focus theft and fails, `prockill` rejects wildcard names, and real-input actions without the foreground helper return `REAL_INPUT_FOREGROUND_ONLY`; L3 restore reports only fields it actually restored, preserves clipboard formats, clears all grants when a shared grant quota is exhausted, and narrows secure-desktop title matching.
- **Browser policy & whitelist** (`src/browser/browser.ts`, `src/browser/edge.ts`, `src/browser/headed.ts`, `src/browser/page.ts`, `src/browser/pageBatch.ts`, `src/policies.ts`): system Edge/Chrome fallback now obeys the same policy as the bundled runtime (headless default, proxy/cert flags, downloads denied) and fails `BROWSER_POLICY_FAILED` after killing the spawned process; page URL scheme whitelist enforced on `page_open`/batch; headed manifest/hash checks tightened; `maxMode` is preserved when saving policies and invalid values are dropped instead of silently discarded.
- **Settings field preservation** (`plugin/lib/settings.js`, `plugin/lib/routes.js`): appearance normalization keeps the `pip` block so saving other settings no longer drops the PiP configuration.
- **Installer & CI** (`scripts/build-installer.ps1`, `.github/workflows/ci.yml`, `tests/buildInstaller.test.ts`): the installer validates required artifacts (`lib/index.js`, `lib/cli.js`, `LICENSE`, Chromium license/manifest/entry + entry SHA-256) and exits 1 with 「拒绝打包：缺少必需产物：…」 (exit 2 when Inno Setup is absent); CI now treats the full test suite as a blocking gate instead of advisory.

### Fixed (Win11 VM acceptance round)
- **Fresh install of the bundled browser never completed** (`scripts/fetch-chromium.mjs`): extraction validated the entry at its final path while the archive was still staged in `win64-<version>.staging-<pid>` (always failed on a clean install), and the staged-entry check referenced an undefined `ENTRY_REL`; both fixed, with a static test plus a real fresh-install run in the VM.
- **Auto-download could hang forever on a stalled connection** (`scripts/fetch-chromium.mjs`, `plugin/lib/routes.js`): the downloader now races the connect and each body read against a 30-second stall timeout with explicit `reader.cancel()`/`abort()`, retries up to 3 attempts, prefers IPv4, and exits explicitly after a failure (a pending fetch handle used to keep the child alive until the 10-minute install timeout). Progress and failures are appended to `artifacts/chromium-download/download.log`. The install timeout was raised from 10 to 30 minutes because slow NAT links can take longer than 10 minutes for the ~124 MB archive.
- **Installer script printed Chinese as GBK when stdout was redirected** (`scripts/build-installer.ps1`): it now forces `[Console]::OutputEncoding = UTF8` (and keeps its UTF-8 BOM) so tests and logs read the same text on any console code page.

## 0.7.0 (2026-12-28)

### Added & Fixed (verified live on Win11 VM)
- **Desktop mutex, mid-loop emergency halt & policy ceiling** (`src/desktop/desktopLock.ts`, `src/browser/pageBatch.ts`, `src/desktop/batch.ts`, `src/procedures/run.ts`, `src/policies.ts`, `src/computer.ts`):
  - Cross-process `desktop.lock` (`O_CREAT|O_EXCL` atomic create, PID-reuse token guard, `EPERM`-safe liveness probe, heartbeat renewal, never held while waiting on L3 user prompts); conflict returns `DESKTOP_BUSY`.
  - Mid-loop `desktop-stopped` checks and 100ms interruptible waits inside `page_batch`, desktop `batch`, and `procedure_run`.
  - Per-page `pageQueue` serializing concurrent `page_*` calls; `AppPolicy.maxMode` deterministic ceiling (`POLICY_CEILING_EXCEEDED`).
- **Event-driven overlays, full-screen hide fallback & synchronized 3-window lifecycle** (`src/desktop/overlay.ts`, `src/desktop/turns.ts`, `src/desktop/desktop.ts`, `src/computer.ts`, `src/cli.ts`, `scripts/windows-takeover.cs`, `src/desktop/win32.ps1`):
  - Debounced `fs.watch` (`50ms`) on `activity.json` / `appearance.json` with `3s` heartbeat fallback.
  - `DWMWA_TRANSITIONS_FORCEDISABLED` on all overlay forms and synchronized hide/ACK/`DwmFlush`/restore fallback on full-screen `CopyFromScreen` when `captureExcluded === false` (or `EVOCU_FORCE_HIDE_OVERLAYS=1`).
  - `overlay.onVisibility` drives `computer.setOverlayActive()` and `turns.keepSign()` so the thought box, audit box, and top capsule appear and hide together (zero premature capsule disappear during >8s pauses; all three hide together after the 20s turn-end linger).
- **PiP thumbnail overlay** (`src/appearance.ts`, `src/desktop/win32.ps1`, `src/desktop/driver.ts`, `src/computer.ts`):
  - Toggle hotspot on the left side of the top `Sign` capsule (physically separated from right-side `停下`), persisted in `appearance.json` (`pip.enabled`, default `false`).
  - Zero-copy `DwmRegisterThumbnail` for live background windows, falling back to latest captured frame PNG + 500ms fading blue click ripple ring when minimized (`IsIconic`), windowless (headless browser/child session), or unavailable; excluded from capture (`WDA_EXCLUDEFROMCAPTURE`) and full-screen hide fallback.
- **Weighted BM25 catalog recall, `saveAs` / `{{vars.*}}` & mixed procedures** (`src/procedures/catalog.ts`, `src/procedures/format.ts`, `src/procedures/run.ts`, `src/tools.ts`):
  - Chinese bigrams + ASCII word + mixed-boundary tokenization with weighted BM25 (`category > 目录.md > procedure.name > procedure.description`), returning Top 3 close candidates with matched operation summaries.
  - Step-level `saveAs` + `{{vars.xxx}}` interpolation (backward-compatible with `{{param}}` and `script.as`), desktop `uia` procedure steps, and `where: "mixed"` browser+desktop orchestration.
- **Online self-healing loop without new MCP tools** (`src/procedures/run.ts`, `src/procedures/format.ts`, `src/tools.ts`):
  - Non-outward replay failures emit a structured `【修复现场包】` (1-based `step`, `expected`, `wanted`, live semantic `delta` via `Page.delta()`, and ±1 step `snippet`).
  - `procedure_save` adds mutually exclusive `patch` (step-level `replace`/`insert`/`delete` validated by `parseProcedure` with `.v<n>.json` backup) and `fromTrace` distillation modes while keeping `tools/list` unchanged.
- **Recovery hints, full tool-level audit density, redaction & `open(path/file, observe)`** (`src/browser/runtime.ts`, `src/desktop/desktop.ts`, `src/shared/faults.ts`, `src/audit.ts`, `src/desktop/turns.ts`, `src/computer.ts`, `README.md`, `README.en.md`):
  - Actionable recovery hints for `BROWSER_RUNTIME_START_FAILED`/`TIMEOUT`, `L3_SECURE_DESKTOP`, and child-session disconnects.
  - Shared `extractErrorCode()` (including `DESKTOP_STOPPED`); `auditedTool()` and `turns.ts` record `ms` and error code across all tools/actions while preserving the 23-field JSONL and 9-column TSV contracts.
  - Redacts successful `desktop uia` (`setValue`/`getText`) and `procedure_run` outputs as `‹内容已隐去 N 字，不入审计›` (failure diagnostics remain visible).
  - `desktop(open, path/file, observe="delta"|"none")` honors zero-screenshot UIA list/binding via shared `observeBound()`.
  - Streamlined `README.md` and `README.en.md` with accurate 25-tool counts (`14` `page_*`), 4-mode matrix, and consolidated changelog links.

### Verified
- Win11 VM live acceptance: **25** expanded tools (`14` `page_*`), BM25 multi-category + description recall, `where: "mixed"` + `saveAs`/`{{vars.*}}` (0 PNG), failure repair pack + `patch` v2 + `.v1.json`, mid-wait emergency stop (`1542ms`, `DESKTOP_STOPPED`), PiP `280×170` toggle with zero capture recursion, tool-level audit `ms`/code tags (`page_open`/`page_read`/`page_close`/`page_batch`), 0 plaintext token leaks across `uia`/`procedure_run`, `open(path, observe="delta"|"none")` (0 PNG), and synchronized 3-window lifecycle (stayed visible across 1.7–14.0s pause; all three vanished 21.2s after `turn/end`).
- Full test suite: **1,067 tests / 1,065 pass / 0 fail / 2 skipped** (`typecheck` 0, `build` 0, `git diff --check` clean).

## 0.6.4 (2026-12-27)

### Fixed (verified live on Win11 26H2 VM)
- **Child-session environment diagnostics & one-click repair** (`scripts/child-session-env.ps1`, `src/desktop/sessionEnv.ts`):
  - `PendingFileRenameOperations` now triggers `needs-restart` only for Remote Desktop / child-session binaries (eliminating false alarms from unrelated leftovers like `360qpesv64.sys.886`) and reports exact trigger source(s).
  - Probes `LocalMachine\Remote Desktop` TLS certificate store (`securityLayer`, `certCount`, `certValid`), emitting a clear `warn` with remediation guidance when empty or missing a valid private-key certificate.
  - Detects and one-click-repairs disabled/stopped core services commonly stripped in low-RAM Win11 images: `SessionEnv`, `UmRdpService` (`block`, repairable; restarts `TermService` when needed), `LanmanServer`, and `VaultSvc` (`warn`, repairable).
- **Child-session host fast-fail & resilience** (`scripts/child-session-host.ps1`):
  - Reads configured non-default `RDPPort` dynamically and applies it to `AdvancedSettings2/7`.
  - Adds `Reset-RdpClientState` (`Disconnect()` + wait up to 3s) before retries/cleanup to avoid `HRESULT E_FAIL`, shortens L1 (`UseCurrentToken`) timeout to `8s`, and sets `EnableAutoReconnect = $false` during initial connect.
  - Combines `OnDisconnected` event handling with a 2s `RDPClient/Operational` `ID=1026` fallback poll (pure ASCII regex `=\s*(\d+)\)` matching both English and Chinese logs) so disconnect `reasonCode` surfaces immediately on the next CredUI prompt; timeouts now include `[sid/prev/rdpState/extReason]`.
- **Settings preview button loading & deduplication** (`plugin/lib/client.js`): adds `previewBusy` state showing `正在打开… / 正在关闭…`, disables duplicate clicks while `/session/preview` is in flight, and clears stale status text on error.

### Verified
- Win11 26H2 stripped VM live test: after restoring `SessionEnv` / `UmRdpService` / `LanmanServer` / `VaultSvc` and restarting `TermService`, child session 2 connected passwordlessly via `UseCurrentToken` in ~2s with WDDM graphics enabled; preview window opened cleanly with no password prompt.
- Full test suite: **1,037 tests / 1,035 pass / 0 fail / 2 skipped** (`typecheck` 0, `build` 0, `pluginClientPreview` `29/29`, PowerShell AST 0 errors & pure ASCII).

## 0.6.3 (2026-12-27)

### Added (verified live on Win11 VM)
- **Top operation banner for dedicated browser (`page_*`)** (`src/computer.ts`, `src/desktop/sessionBanner.ts`, `src/desktop/win32.ps1`): reuses the main desktop capsule banner (`hwnd: 0, glow: false`) to display `DSH正在操作专用浏览器` during `page_*` calls without stealing focus or adding a full-screen border. Stays visible across consecutive steps, auto-hides after 8s idle, hides immediately on `stop()`, never overrides an active child-session banner, and explicitly re-asserts `capsule.TopMost = true` on `Show()`.
- **On-demand headed (GUI) Chromium installer & hot-switch** (`src/browser/headed.ts`, `scripts/fetch-chromium-headed.mjs`, `src/browser/runtime.ts`, `src/browser/browser.ts`): downloads pinned official Chrome for Testing `159.0.8154.112` (`win64/chrome-win64.zip`) into `~/.evolution-computer-use/chromium-headed/` (keeps the Release tarball lean and survives plugin upgrades). Supports `--dest` / `--verify` / `--force` / `--zip` / `--remove` (also removes empty root dir). Toggling headless ↔ headed hot-switches on the next `page_*` call while preserving the same `profileDir` and logins/localStorage. `BrowserStatus` adds `headed?: boolean`.
- **Settings UI & routes** (`plugin/lib/routes.js`, `plugin/lib/client.js`): added `POST /browser/headed/install` and `POST /browser/headed/mode` (rejects enabling headed before install with HTTP 400), plus the `专用浏览器图形界面（可视化观看）` card with install/verify, headed/headless toggle, and remove buttons. Uninstalled state reports `ok` (not an error).

### Verified
- Win11 VM live acceptance: banner text/no-focus/8s auto-hide, uninstalled HTTP 400 guard, live Chrome for Testing download (307 files / 694.6 MB) + SHA-256 verification, side-by-side visible GUI Chrome window + top banner, `localStorage` (`kept-123`) persisted across headless → headed → headless switches, clean removal.
- Automated tests: **1,032 tests / 1,030 pass / 0 fail / 2 skipped**; targeted re-check after final polish: `browserClose` + `browserHeaded` + `nativeLoader` (`26/26`), `win32.ps1` pure ASCII & AST (`11/11`).

## 0.6.2 (2026-12-27)

### Fixed & Improved (verified with real Win11 VM + `deepseek-flash` LLM retest)
- **Visible text delta in `page_delta` / `page_batch`** (`src/shared/delta.ts`, `src/browser/page.ts`): added `diffTextLines(prev, next)` so non-interactive added text (e.g. search results and newly loaded rows) is appended under `—— 新增文字 ——` even when no controls change (deterministic frequency accounting, capped at 12 lines / 600 chars / 160 chars per line).
- **`page_eval` uninvoked-function guard** (`src/browser/page.ts`, `src/tools.ts`): rejects standalone `() => ...` / `async () => ...` / `function() ...` expressions that evaluate to `undefined` with a clear `return` hint instead of silently returning `null`; updated description to state that `script` runs as an async function body.
- **`desktop` `observe` discoverability** (`src/tools.ts`): documented `observe: "delta"` (0 PNG + UIA list & baseline on `open`) and `observe: "none"` (0 PNG) directly in `desktop`'s description and parameter schema; updated `page_delta` description to mention added text.
- **Session-env local-account false alarm** (`src/desktop/sessionEnv.ts`, `plugin/lib/client.js`, from `ff10982`): when `accountType === 'local'`, no Windows Hello PIN is configured, and the last logon used `PasswordProvider`, `DevicePasswordLessBuildVersion=2` now reports `info` instead of a red repairable `block`, with Autologon guidance on the settings card (Win11 VM red warning pixels: `1360 → 0`).

### Verified (Win11 VM, real `deepseek-flash` LLM across T1–T3)
- **T1–T3 totals** (`v0.6.0` → `v0.6.1` → `v0.6.2`): LLM turns `20 → 25 → 16` (**−36.0%** vs `v0.6.1`, **−20.0%** vs `v0.6.0`); tool calls `17 → 21 → 13` (**−38.1%** vs `v0.6.1`); images `1 (1,956B) → 2 (18,475B) → 0 (0B)` (**−100%**); `promptTokens` `554,587 → 740,078 → 444,290` (**−40.0%** vs `v0.6.1`, **−19.9%** vs `v0.6.0`); tool latency `18,145 → 5,324 → 4,087 ms`; end-to-end latency `52,062 → 47,204 → 31,695 ms` (**−32.9%** vs `v0.6.1`, **−39.1%** vs `v0.6.0`).
- **T3 highlight** (desktop WinForms): model adopted `desktop(open, observe="delta")` + `batch[uia:setValue, uia:invoke, uia:getText, verify:false]`, cutting turns **`10 → 5` (−50%)**, tool calls **`9 → 4`**, images **`1 → 0`**, `promptTokens` **`258,327 → 124,171` (−51.9%)**, and end-to-end **`15,298 → 8,503 ms`**.
- **T1 highlight** (web form/search): `page_eval` worked on first try (no `page_shot`), cutting turns **`10 → 6`**, images **`1 (16,519B) → 0`**, `promptTokens` **`357,843 → 195,247` (−45.4%)**, and end-to-end **`24,174 → 15,240 ms`**.
- **T2** (dynamic list): held at `5 turns / 4 calls / 0 images` (`NEW-TITLE-BETA-A1/B2` returned directly in `page_batch` delta; `t2-irreversible.log` absent).
- Full test suite: **1,024 tests / 1,022 pass / 0 fail / 2 skipped**.

## 0.6.1 (2026-12-27)

### Improved (driven by real LLM A/B testing with `deepseek-flash`)
- **`page_batch` trailing delta header** (`src/browser/pageBatch.ts`): explicitly notes that the final page state delta is already included so models skip redundant trailing `page_read` calls.
- **Bare `wait` guidance** (`src/browser/pageBatch.ts`, `src/tools.ts`): adds a hint when a bare `wait` without `condition` exceeds 2s and updates tool descriptions to prefer `expect` / conditional `wait` (returns immediately when ready instead of sleeping 10s).
- **`desktop(open)` `observe` support** (`src/desktop/desktop.ts`): supports `observe: "none"` (0 PNG) and `observe: "delta"` (fetches `uia op=list`, initializes `lastUia` baseline, 0 PNG — collapsing `open → uia:list` into 1 turn).
- **UIA `batch` example** (`src/tools.ts`): added a concrete `uia setValue → uia invoke → expect` example in the `batch` description to encourage batched desktop sequences.

### Verified
- Full test suite: **1,020 tests / 1,018 pass / 0 fail / 2 skipped**.

### Note on `v0.6.0` benchmark numbers
- The `−78.59%` round-trips / `−89.29%` latency / `−100%` screenshots numbers below were measured on an **isolated local tool-layer scripted benchmark (no LLM in loop)**. Real LLM (`deepseek-flash`) A/B results on T1–T4 showed **−15.8%** tool text bytes, **−8.0%** tool calls (T2: **−33.3%**), hot-session cache hit rate **94.50% → 95.34% (+0.84 pp)**, and verified honest screenshot fallback on Canvas (`T4`).

## 0.6.0 (2026-12-27)

### Added
- **Semantic delta diff engine** (`src/shared/delta.ts`): deterministic `+ / ~ / -` diffing for browser DOM `@ref` controls and Windows UIA trees (`diffControls`, `formatControlDelta`, `parseUiaElements`).
- **Perceptual hash & dirty-region bounding box** (`src/shared/perceptual.ts`): 8×8 luminance block hash (`computeBlockHash`, `hammingDistanceHex`, `perceptuallySimilar`) and thresholded minimal changed rect (`dirtyBoundingBox`, `expandDirtyRect`).
- **Event-driven browser fast loop** (`src/browser/fastLoop.ts`, `src/browser/page.ts`): idempotent read-only `MutationObserver` + `PageFastState` memory cache for 0ms clean `page_delta` reads and coalesced async prefetch.
- **Browser action chunking & delta tools** (`src/browser/pageBatch.ts`, `src/tools.ts`): new `page_delta` and `page_batch` tools (`open`/`click`/`type`/`press`/`scroll`/`wait`/`expect`/`eval`, `optional`, `outward: true` hard stop, trailing delta with 0 screenshots).
- **Upgraded desktop `batch`** (`src/desktop/batch.ts`, `src/tools.ts`): added local `expect` assertions (`title` / `text`), `optional: true` skipping, `outward: true` hard boundary stop (requires `confirm: true`), and `abortOnPopup` real new-window HWND detection.
- **Desktop `observe` mode & UIA `Value` emission** (`src/tools.ts`, `src/desktop/desktop.ts`, `src/desktop/win32.ps1`): exposed and validated `observe: "none" | "delta" | "crop" | "full"` on `desktop`; `UiaRow` now emits `ValuePattern` values (capped at 200 chars, pure ASCII, no BOM); rebuilt deterministic `wcu-win32-netfx.dll`.
- **Safe local micro-macros & A/B metrics** (`src/desktop/microMacro.ts`, `src/shared/benchMetrics.ts`): 4 built-in non-outward micro-macros (`dismiss-modal`, `focus-and-type`, `search-submit`, `uia-set-and-invoke`) and strict recorded-sample benchmark aggregator.
- **Prompt guidance update** (`src/instructions.ts`): steers agents toward `page_delta` / `page_batch` / `batch` + `observe: "none" | "delta"` first.

### Verified (Win11 VM, local tool-layer A/B benchmark)
- Round-trips: **−78.59%** (`t1: 6→1`, `t2: 4→1`, `t3: 4→1`)
- End-to-end tool latency: **−89.29%** (`t1: 1606→63ms`, `t2: 115→53ms`, `t3: 809→155ms`)
- Screenshots: **−100%** (`2/1/2 → 0/0/0`)
- Average response text bytes: **845.3B → 219.7B (−74.0%)**
- Desktop `observe` verified live: `none` (`90ms`, 0 PNG, 12B), `bogus` rejected loudly, `delta` (`337ms`, 0 PNG, `~ [1] Edit Note: alpha -> alphabeta`).
- Full test suite: **1,019 tests / 1,017 pass / 0 fail / 2 skipped**.

## 0.5.0 (2026-12-26)

### Added
- **Bundled Chromium runtime** (`src/browser/runtime.ts`, `vendor/chromium/manifest.json`): version-pinned Chromium headless shell (`159.0.8154.112`) with SHA-256 verification and isolated profile; system Edge/Chrome is used only when `EVOCU_BROWSER_ALLOW_SYSTEM=1` is set explicitly.
- **L3 foreground authorization** (`src/desktop/l3.ts`, `scripts/l3-authorize.ps1`): prompt tone + non-focus-stealing notification, 15s default-deny timeout, target/action/count/duration and once/session binding, state restore, full audit, secure-desktop fail-closed refusal (`L3_SECURE_DESKTOP`).
- **Child-session container (`session` mode)** with environment probe/repair, loopback preview bridge, preview FPS selector, and one-click stop.
- **Plugin status & diagnostics UI** (`状态检测` tab in `plugin/lib/client.js`, routes `GET /plugin-status`, `POST /browser/install`, `POST /quick-selftest`): runtime/build/DLL/browser checks, prebuilt Chromium hash verification & download/install button, latest selftest summary card, and isolated quick self-check runner.
- **Runtime vs saved mode fallback banner** in `DesktopModeControl` when DSH safely falls back `session`/`foreground` to `background` on boot.
- **Background modifier-key guidance & procedure preflight**: `backgroundModifierHint()` in `src/desktop/desktop.ts` adds zero-focus alternatives for common shortcuts (`ctrl+a/c/v/x/s/z`) while keeping `MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND`; `preflightDesktopProcedure()` in `src/procedures/run.ts` flags modifier steps before replay in background mode.
- **Precompiled native DLL fast path** (`scripts/native-loader.ps1`, `scripts/build-native.ps1`) with deterministic builds and SHA-256/sourceHash verification for `win32`, `session`, and `takeover`.
- **Foreground prompt sound** (`plugin/lib/foreground-sound.mjs`, `scripts/generate-foreground-sounds.mjs`) with 3 built-in presets, custom WAV upload, and multi-tab deduplicated cue watcher.
- **Trace & visual diff tooling**: `trace export`, `trace distill`, `trace visual`, and CAS-backed screenshot diffing.
- **Background desktop primitives**: `displays`, `registry`, `prockill`, `notify`, `waitfor`, `batch`, plus `uia` controls and `EVOCU_IMAGE_EDGE`.

### Changed & Hardened
- **`Desk.Key` zero-foreground-impact**: removed `AttachThreadInput`, `SetKeyboardState`, and `Thread.Sleep(200)` from `src/desktop/win32.ps1`; single keys use pure `PostMessage`, modifier combos fail loudly with `MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND`.
- **Removed global `WH_MOUSE_LL` hook** from `scripts/child-session-host.ps1` in favor of local rising-edge `GetAsyncKeyState(1)` polling only while the preview window is visible.
- **Safe boot mode resolution** (`resolveBootDesktopMode` in `src/desktop/modeFile.ts`): DSH startup respects `desktop-stopped` and never auto-launches `session` or `foreground` (falls back to `background` with `remember: false` without overwriting `desktop-mode.json`).
- **Selftest alignment**: `desktop-window` `shortcut` subcheck now verifies single-key `F9` delivery AND `ctrl+s` refusal (`MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND`).
- **Unified version `0.5.0`** across `package.json`, `package-lock.json`, `plugin/package.json`, `server.json`, and `scripts/native/manifest.json`; removed unused legacy `native`/`ocr`/`clipboard` entries from `scripts/native/manifest.json`.
- **Code review hardening across 30+ files**: CSRF loopback `Host` checks, atomic temp writes, UTF-8 byte-safe scanning, fail-closed `secureDesktop`, `timingSafeEqual` hello key, certificate store `try/finally`, CSS `#AARRGGBB` color conversion, and Windows VM 11 acceptance verification.

### Fixed
- Fixed `tests/desktopModeControl.test.ts` stale boot assertion and `tests/fixtures/session-startup-guard-watch.ps1` live host PID collision (`Get-ProtectedProcessIds` stubbed in fixture).
- Fixed missing `?` in `/foreground-sound/audio` URL, `PerAppPanel` `session` labels, `lastGood` optimistic overwrite, and `desktop-mode.json` rollback handling.
