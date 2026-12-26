# Changelog

All notable changes to `evolution-computer-use-win` are documented in this file.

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
