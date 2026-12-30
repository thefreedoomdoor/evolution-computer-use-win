# evolution-computer-use-win

English | [简体中文](README.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.16-informational)](package.json)
[![Windows](https://img.shields.io/badge/desktop-Windows%2010%2F11-0078D4)](package.json)
[![MCP](https://img.shields.io/badge/protocol-stdio-6E4AFF)](https://modelcontextprotocol.io)

Multi-mode Computer Use plugin and stdio MCP server for **Windows 10/11 + latest DeepSeek Harness (DSH)**. One install registers both the MCP server and the DSH settings UI. Runtime: **single Node host + managed bundled Chromium subprocess** (pinned `159.0.8154.112`, isolated profile, headless by default). The npm package no longer ships the Chromium binary (tarball well under 100 MB); it is downloaded in the background on first start after install/update (can be disabled), while the offline installer still bundles it.

## Highlights

- **Four execution modes**: isolated browser, L1 background window, Win11 child session, and L3 foreground authorization — never silently escalates across permission tiers.
- **Fast, low-token loop**: `page_delta` / `page_batch`, `MutationObserver` fast-loop cache, visible-text & control diffs, perceptual dirty-region cropping, desktop `observe: "delta" | "none"`, and UIA `batch`.
- **Prompt-cache friendly**: `--lazy-tools` (default on in DSH plugin) freezes `tools/list` after expansion; online repair & distillation extend `procedure_save` without adding MCP tools.
- **Self-evolving procedures & mixed flows**: plain JSON procedures with `.v<n>.json` backups, BM25 `computer_use` recall, `saveAs` / `{{vars.*}}`, `where: "mixed"` browser+desktop workflows, structured failure repair packs, and `patch` / `fromTrace` save modes.
- **Live visual audit (zero extra LLM)**: top capsule banner (including headless browser indicator), double-`Esc` / button emergency stop, thought & audit overlays, optional PiP thumbnail (`DwmRegisterThumbnail` with `IsIconic` frame fallback & fading click marker), and capture exclusion + full-screen hide fallback.
 - **Verified**: 1,151 `node:test` tests (1,149 passing, 0 failing, 2 opt-in live tests skipped by default).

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
dsh plugin --profile desktop add thefreedoomdoor/evolution-computer-use-win#v0.7.1

# Or Release tarball (prebuilt lib/ and native DLLs; Chromium downloads on first start)
dsh plugin --profile desktop add "https://github.com/thefreedoomdoor/evolution-computer-use-win/releases/download/v0.7.1/evolution-computer-use-win-0.7.1.tgz"
```

Fully restart DSH after install. The npm package does not include the Chromium binary (about 230 MB unpacked): on plugin apply, if the runtime is missing and auto-download is enabled (default), it is fetched and installed in the background, after which `page_*` works.

- **Disable auto-download**: turn off 「安装插件后自动下载内置浏览器」 in the DSH settings 「状态检测」 card, or set `EVOCU_BROWSER_AUTO_INSTALL=0` before starting DSH.
- **Manual install / repair / uninstall**: use 「下载并安装 / 检查修复专用浏览器」 in settings, or 「卸载内置浏览器」 (second confirmation); from the package directory run `node scripts/fetch-chromium.mjs` (add `--remove` to uninstall).
- **Offline installer**: the Inno installer built by `scripts/build-installer.ps1` still bundles Chromium and does not depend on the first-start download.

## Tool Surface (25 tools)

- **Browser (14)**: `page_open`, `page_read`, `page_delta`, `page_batch`, `page_click`, `page_type`, `page_press`, `page_scroll`, `page_wait`, `page_eval`, `page_shot`, `page_tabs`, `page_switch`, `page_close`.
- **Procedures & Catalog (5)**: `computer_use`, `procedure_run`, `procedure_save` (`json` | `patch` | `fromTrace`), `procedure_note`, `procedure_routines`.
- **Desktop (4)**: `desktop`, `batch`, `inspect_window`, `desktop_mode`.
- **Auxiliary (2)**: `init`, `inbox_read`.

## Safety & Troubleshooting

- **Concurrency**: `pageQueue` serializes browser actions; cross-process `desktop.lock` (atomic create, PID-reuse token, heartbeat renewal, never held during L3 prompts) prevents interleaved input (`DESKTOP_BUSY`).
- **Policy ceiling**: `app-policies.json` supports optional `maxMode` (`POLICY_CEILING_EXCEEDED`).
- **Audit density**: `audit/` and `audit-live.tsv` include step latency (`ms`), error code, and policy tags while preserving the 23-field JSONL and 9-column TSV formats (typed text and page content remain redacted).
- **Diagnostics**: `BROWSER_RUNTIME_*` errors include recovery hints (`node scripts/fetch-chromium.mjs --verify`, or reinstall/uninstall from settings). After uninstalling the built-in browser, `page_*` reports the missing runtime (`BROWSER_RUNTIME_BINARY_MISSING`); reinstall from settings or run `node scripts/fetch-chromium.mjs`. Stripped Win11 child-session services are detected and repaired from the settings UI.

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
