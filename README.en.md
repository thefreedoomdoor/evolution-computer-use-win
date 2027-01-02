# evolution-computer-use-win

English | [简体中文](README.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.16-informational)](package.json)
[![Windows](https://img.shields.io/badge/desktop-Windows%2010%2F11-0078D4)](package.json)
[![MCP](https://img.shields.io/badge/protocol-stdio-6E4AFF)](https://modelcontextprotocol.io)

A **deterministic, auditable, token-efficient Windows automation engine** for long-running unattended tasks (DSH plugin + stdio MCP server). If you only want to casually click around web pages, a lightweight browser bridge extension is enough; reach for this project when you need **high-frequency reuse, low-cost deterministic replay, and long-running workflows that do not fall over**.

Runtime: **single Node host + managed bundled Chromium subprocess** (pinned `159.0.8154.112`, isolated profile, headless by default; optional `bridge-ext/` MV3 extension for explicit single-tab access to daily Edge/Chrome). The npm package has **zero runtime dependencies** and does not ship the Chromium binary (~1.5 MB tarball); Chromium downloads in the background on first start (can be disabled), while the offline installer bundles it.

## Highlights

- **Zero runtime dependencies & supply-chain hygiene**: `dependencies` is empty (`package-lock.json` contains only 5 dev/type packages and no `cross-spawn`); legacy `0.5.0–0.7.x` transitive CVE references no longer apply to the current dependency tree.
- **Unattended Workbench (v1.0.0)**: concurrent isolated Tab Pool (default 4, clamped `1..8`), Routines scheduler (`interval` / `cron` / `quietHours` / circuit breaker + repair tickets auto-resolved on `procedure_save`), redacted `evolution-computer-use-win doctor [--json]`, and lossless `schemaVersion: 1` migrations.
- **Browser Bridge (v0.10.0)**: optional `bridge-ext/` MV3 extension + loopback WebSocket broker (off by default, read-only by default, per-tab 30-min TTL, incognito blocked, password/OTP/payment privacy curtain with automatic lift on `handoff`).

- **Four execution modes**: isolated browser, L1 background window, Win11 child session, and L3 foreground authorization — never silently escalates across permission tiers.
- **Fast, low-token loop**: `page_delta` / `page_batch`, `MutationObserver` fast-loop cache, visible-text & control diffs, perceptual dirty-region cropping, desktop `observe: "delta" | "none"`, and UIA `batch`.
- **Prompt-cache friendly**: `--lazy-tools` (default on in DSH plugin) freezes `tools/list` after expansion; online repair & distillation extend `procedure_save` without adding MCP tools.
- **Self-evolving procedures & mixed flows**: plain JSON procedures with `.v<n>.json` backups, BM25 `computer_use` recall, `saveAs` / `{{vars.*}}`, `where: "mixed"` browser+desktop workflows, structured failure repair packs, and `patch` / `fromTrace` save modes.
- **Visual grounding 2.0 & auto-distill (v0.9.0)**: multi-monitor / Per-Monitor DPI and `monitor` screenshots; page & desktop `overlay: "som" | "grid"` with desktop `click(mark)` / `zoom(cell)` and UIA+OCR merge; procedure control flow `ifExists` / `repeatUntil` / `onError`; successful traces auto-distill into reviewable drafts under `procedures/_drafts/` (approve in settings 「操作审阅」); headless browser launches no longer pop a visible console window on Windows (started detached through the hidden PowerShell helper `scripts/spawn-hidden.ps1`).
- **Live visual audit (zero extra LLM)**: top capsule banner (including headless browser indicator), double-`Esc` / button emergency stop, thought & audit overlays, optional PiP thumbnail (`DwmRegisterThumbnail` with `IsIconic` frame fallback & fading click marker), and capture exclusion + full-screen hide fallback.
- **L3 foreground fix (v0.8.1)**: the elevated foreground helper is no longer reported as stopped after it connects to the named pipe; start failures now distinguish user stop, elevated-helper startup crash and pipe handshake timeout, with diagnostics; the L3 authorization prompt now lays itself out from measured text so its buttons are never clipped.
- **Self-evolution guardrails (v0.8.0)**: untrusted page/desktop reads mark the session; risky saves (desktop / `outward` / `script`) become drafts until the user reviews the diff in DSH settings 「操作审阅」; selector linter + `testId` anchors; `handoff` steps for QR/2FA/payment with a privacy state and read-only verify.
- **Desktop perception (v0.8.0)**: zero-dependency WinRT OCR (`desktop` `locate_text` / `click_text` / `shot ocr:true` text layout, OCR hints in `inspect_window`); desktop steps prefer semantic anchors (`automationId` / `controlType+name` / OCR text) with pixel fallback and `anchor-miss`; `DESKTOP_STATE_CHANGED` aborts blind replay when the window changes.
- **Browser source choice (v0.8.0)**: settings 「浏览器来源」 switches between the dedicated browser and the system browser via a read-only single-tab bridge (confirmed through a DSH full-permission style risk modal); the dedicated browser can temporarily borrow system Edge/Chrome with its own profile; downloader supports mirrors and HTTP Range resume; DSH conflict detection; EvoCU-Bench response-size/token-estimate metrics and public `RESULTS.md`.
- **Verified**: 1,377 `node:test` tests (1,375 passing, 0 failing, 2 opt-in live tests skipped by default).

## Modes

| Mode | Focus / Cursor | Mechanism | Security Boundary |
| --- | --- | --- | --- |
| **Isolated Browser** (`page_*`) | No | Bundled Chromium `159.0.8154.112` + CDP + isolated profile (optional headed GUI installer) | `http(s)`/`about:blank` only; downloads denied; top banner `DSH正在操作专用浏览器` |
| **L1 Background** (`background`) | No | `PrintWindow` / UIA / pure `PostMessage` | Blocks `ELEVATED`, browser/Java/Qt real-input-only targets, and modifier combos (`MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND`) |
| **Win11 Child Session** (`session`) | No | Local Child Session + dynamic `RDPPort` | Needs `SessionEnv`/`UmRdpService` + account password; diagnostics & one-click repair in settings |
| **L3 Foreground** (`foreground`) | Yes | Named-pipe takeover + overlay host | Explicit user consent + sound/non-focus L3 prompt (15s default deny); denied on secure desktop (`L3_SECURE_DESKTOP`) |

## Quick Start

```powershell
# Recommended (latest DSH)
dsh plugin --profile desktop add thefreedoomdoor/evolution-computer-use-win#v0.9.0

# Or Release tarball (prebuilt lib/ and native DLLs; Chromium downloads on first start)
dsh plugin --profile desktop add "https://github.com/thefreedoomdoor/evolution-computer-use-win/releases/download/v0.9.0/evolution-computer-use-win-0.9.0.tgz"
```

Fully restart DSH after install. The npm package does not include the Chromium binary (about 230 MB unpacked): on plugin apply, if the runtime is missing and auto-download is enabled (default), it is fetched and installed in the background, after which `page_*` works.

- **Disable auto-download**: turn off 「安装插件后自动下载内置浏览器」 in the DSH settings 「状态检测」 card, or set `EVOCU_BROWSER_AUTO_INSTALL=0` before starting DSH.
- **Manual install / repair / uninstall**: use 「下载并安装 / 检查修复专用浏览器」 in settings, or 「卸载内置浏览器」 (second confirmation); from the package directory run `node scripts/fetch-chromium.mjs` (add `--remove` to uninstall).
- **Offline installer**: the Inno installer built by `scripts/build-installer.ps1` still bundles Chromium and does not depend on the first-start download.

## Tool Surface (25 tools)

- **Browser (14)**: `page_open`, `page_read`, `page_delta`, `page_batch`, `page_click`, `page_type`, `page_press`, `page_scroll`, `page_wait`, `page_eval`, `page_shot` (`overlay: som | grid`), `page_tabs`, `page_switch`, `page_close`.
- **Procedures & Catalog (5)**: `computer_use`, `procedure_run`, `procedure_save` (`json` | `patch` | `fromTrace`), `procedure_note`, `procedure_routines`; steps support `ifExists` / `repeatUntil` / `onError`, and auto-distilled drafts wait in `procedures/_drafts/` for review.
- **Desktop (4)**: `desktop` (`overlay: som | grid`, `monitor`, `click(mark)`, `zoom(cell)`), `batch`, `inspect_window`, `desktop_mode`.
- **Auxiliary (2)**: `init`, `inbox_read`.

## Safety & Troubleshooting

- **Concurrency**: `pageQueue` serializes browser actions; cross-process `desktop.lock` (atomic create, PID-reuse token, heartbeat renewal, never held during L3 prompts) prevents interleaved input (`DESKTOP_BUSY`).
- **Policy ceiling**: `app-policies.json` supports optional `maxMode` (`POLICY_CEILING_EXCEEDED`).
- **Audit density**: `audit/` and `audit-live.tsv` include step latency (`ms`), error code, and policy tags while preserving the 23-field JSONL and 9-column TSV formats (typed text and page content remain redacted).
- **Diagnostics**: `BROWSER_RUNTIME_*` errors include recovery hints (`node scripts/fetch-chromium.mjs --verify`, or reinstall/uninstall from settings). After uninstalling the built-in browser, `page_*` reports the missing runtime (`BROWSER_RUNTIME_BINARY_MISSING`); reinstall from settings or run `node scripts/fetch-chromium.mjs`. Stripped Win11 child-session services are detected and repaired from the settings UI.

## Benchmark (EvoCU-Bench)

The tool-layer suite (9 tasks across browser / desktop / mixed / self-evolution / security, isolated sandboxes) is reproducible with one command:

```powershell
npm run bench
```

Latest Windows host run (2027-01-01, Node v24.21.0, v0.9.0): **9/9 PASS**, 12.7s total, 24,873 response chars / 6,222 estimated tokens (`ceil(chars / 4)`, a deterministic estimate — not a model tokenizer count); T1 100/100 (11 turns, 0 images), T5 mixed replay 1,179ms, T6 replay 61ms vs 788ms baseline (−92%), layout-change self-heal (T7) passed; zero focus steals, zero clipboard mutations, zero audit canary leaks. Per-task table, metric definitions and the four-mode matrix live in [`bench/evocu-bench/RESULTS.md`](bench/evocu-bench/RESULTS.md); real-LLM rounds/token comparison lives in [`bench/evocu-bench/AGENT_TASKS.md`](bench/evocu-bench/AGENT_TASKS.md). Manual CI: `.github/workflows/bench.yml` (`workflow_dispatch`).
## Development & Changelog

```powershell
npm run typecheck
npm run build
npm test
git diff --check
```

See [CHANGELOG.md](CHANGELOG.md) for full release notes and benchmark data, and [README.md](README.md) for the complete Chinese reference.

## License

MIT. Merged from [chenkezhen480/evolution-computer-use](https://github.com/chenkezhen480/evolution-computer-use) and [Yu-tao-Li/dsh-computer-use-win](https://github.com/Yu-tao-Li/dsh-computer-use-win). See [NOTICE.md](NOTICE.md).
