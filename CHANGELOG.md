# Changelog

All notable changes to `evolution-computer-use-win` are documented in this file.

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
