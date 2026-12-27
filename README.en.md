# evolution-computer-use-win

English | [简体中文](README.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.16-informational)](package.json)
[![Windows](https://img.shields.io/badge/desktop-Windows%2010%2F11-0078D4)](package.json)
[![MCP](https://img.shields.io/badge/protocol-stdio-6E4AFF)](https://modelcontextprotocol.io)

Computer use for **DeepSeek Harness** over the Model Context Protocol (stdio): the agent learns how to use a website or a desktop program, saves that as a procedure, and replays it later without spending model steps on discovery again.

- Browser control and, on Windows, background desktop control.
- A software index built by `init`: where every program lives, stored encrypted, refreshed on every start, so "open WeChat" never needs a pasted path.
- Learned procedures are plain JSON files: versioned, repairable, shareable between agents.
- One DSH plugin installs both halves — the MCP server and the settings UI — with Node as the only main runtime: one Node process plus a managed bundled Chromium child process (pinned 159.0.8154.112, headless by default), with no separate browser to install; the MCP is declared through the official connector manager (`@deepseek-ai/dsh-mcp-manager/server`), so it appears under DSH Connectors → Custom MCP servers.

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Install](#install)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Tools](#tools)
- [Procedures](#procedures)
- [Desktop control](#desktop-control)
- [Overlays and appearance](#overlays-and-appearance)
- [Inbox](#inbox)
- [Message log](#message-log)
- [Files](#files)
- [Security and risks](#security-and-risks)
- [Multiple agents](#multiple-agents)
- [Development](#development)
- [Update notes](#update-notes)
- [Design notes](#design-notes)
- [License and credits](#license-and-credits)

## Features

| Capability | What you get |
| --- | --- |
| **Learn once, replay forever** | A working session is saved as a procedure; the next run executes it directly, and a repair updates the same file in place. |
| **Browser control** | Eleven `page_*` tools drive the bundled Chromium headless shell (pinned 159.0.8154.112, headless by default) on a dedicated profile over a fully built-in CDP stack, so the agent's logins stay its own and your browser is never touched. System Edge/Chrome is a fallback only when `EVOCU_BROWSER_ALLOW_SYSTEM=1` is set explicitly. |
| **Background desktop control** | The agent sees one window's screenshots and posts input straight to that window. Your mouse pointer, focus and clipboard stay yours; a covered window can still be read and clicked. Background key presses use pure `PostMessage` (no `AttachThreadInput`/`SetKeyboardState`); modifier combinations are rejected with `MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND` plus actionable UIA/paste/L3/session hints. |
| **Child-session container (`session` mode)** | Uses real input on a separate Windows child-session desktop, leaving the main mouse and keyboard alone. The settings page first probes the environment and offers a one-click repair after your confirmation; whether it can run is whatever `/session/status` reports. |
| **Visible while it works** | A banner at the top of the screen says `DSH正在操作{app}` and carries a stop button for as long as the agent operates this computer. Wording, size, position, colors, fonts and spacing are yours to set. |
| **Actions with reasons** | A second panel beside the thought panel lists every click, scroll, double or right click, key combination, program open or close and screenshot, each with the reason the agent gave. The same rows are kept in daily audit files. |
| **Per-app foreground rules** | One program can be sent to foreground while everything else stays in background. A window picker fills the rule, and a background rule avoids whole-screen captures for that program. |
| **Knows where your programs are** | `init` scans the Start menu, App Paths, uninstall entries and Program Files, keeps the result in an encrypted `apps-index.enc`, and refreshes it on every DSH start. `open WeChat` no longer needs a path from you. |
| **Tested on first run** | The first start drives a local page through the bundled Chromium browser tools (the browser flow must not skip; a missing bundled Chromium is a failure with a repair hint), then runs a 13-action diagnostic on a sci-fi HUD: left click, double click, right click, scroll, drag, move without clicking, streaming and plain typing, background single-key + modifier guard (`F9` delivered and `ctrl+s` refused with `MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND`), opening and closing a program, and opening and closing a document. A document with no default program only records a warning and falls back to the built-in viewer, not a failure. It writes `init-report.json` and a readable `.md` with the per-action matrix and screenshots. Run it again any time with `evolution-computer-use-win init`, or check the latest summary and run a quick isolated check from the Settings `状态检测` tab. |
| **One install, both halves** | Installing the DSH bundle registers the stdio MCP server and the settings UI together; there is no separate companion plugin. The MCP is declared through `@deepseek-ai/dsh-mcp-manager/server`, so it appears under DSH Connectors → Custom MCP servers. |
| **Everyday desktop primitives** | Besides screenshots, clicks and typing, background `desktop` offers `uia` (read controls; invoke/setValue/select/toggle/expand/collapse/scrollIntoView/getText/wait), `inspect` / `inspect_window`, `clipboard` / `paste`, `displays` (monitor geometry), `registry` (read-only), `prockill` (end a process; system-critical ones refused), `notify` (system notification), `waitfor` (wait for a window), and `batch` (several steps in one call). |
| **Tunable token use** | The shot long edge is configurable with `EVOCU_IMAGE_EDGE` (256–2048, default 1024); `uia list` returns up to 500 controls; `--lazy-tools` / `EVOCU_LAZY_TOOLS=1` lists only `computer_use` and `desktop_mode` first and expands the rest after loading (on by default in the DSH plugin). |
| **Self-repair that keeps working** | Failed replays fall back to the last two saved versions, and results are checked so a broken selector fails loudly instead of reporting "done". |
| **Auditable by design** | Every operation is a readable file, every change leaves an old version behind, and every desktop action passes through one visible, stoppable channel. |

## Requirements

| Requirement | Notes |
| --- | --- |
| **OS** | Windows 10 or 11. The bundled Chromium headless shell and desktop control ship for Windows only. |
| **Node.js** | 22.16.0 or newer — the only main runtime. |
| **Browser** | Nothing to install: the plugin bundles a pinned Chromium headless shell (159.0.8154.112) and uses its own profile. System Edge/Chrome is a fallback only when `EVOCU_BROWSER_ALLOW_SYSTEM=1` is set explicitly. |
| **Host** | **DeepSeek Harness** with plugin support. This project is a DSH plugin bundle: the same install adds the settings page and registers its own MCP server. Not adapted for other agent apps. |
| **Privileges** | None for background desktop control. Foreground mode (L3) needs administrator rights, raises a UAC prompt, and asks for L3 authorization with a prompt tone + a non-focus-stealing notification. |

## Install

### Option 1: Short GitHub shorthand via `dsh plugin` (recommended)

`dsh plugin add` forwards directly to `pnpm add`, so you can install with `owner/repo` instead of a full URL (omit `#v0.6.4` to track the latest default branch):

```powershell
# Pinned release tag (recommended)
dsh plugin --profile desktop add thefreedoomdoor/evolution-computer-use-win#v0.6.4

# Latest default branch
dsh plugin --profile desktop add thefreedoomdoor/evolution-computer-use-win
```

(Replace `desktop` with `web` if you use the web profile.) **Fully restart DSH** after installing. One install adds the settings page and registers the MCP server automatically — there is no separate `mcpServers` entry and no companion plugin. The MCP is declared with `@deepseek-ai/dsh-mcp-manager/server` (falling back to `@deepseek-ai/dsh-mcp-client` if the host has no manager), so it shows under Connectors → Custom MCP servers.

This method requires `git` and runs `npm run build` via `prepare`. If your checkout does not include the prebuilt Chromium headless shell, open Settings → **状态检测** → **下载并安装专用浏览器** (or run `npm run fetch:chromium` inside the package folder). If pnpm blocks dependency build scripts in your profile, approve the build or use the Release bundle in Option 2.

### Option 2: Install the Release offline bundle (no build step, Chromium included)

The GitHub Release tarball ships prebuilt `lib/`, all 3 precompiled native DLLs, and the pinned Chromium headless shell (`159.0.8154.112`) — no `git`, no build step, and no separate browser required:

```powershell
dsh plugin --profile desktop add "https://github.com/thefreedoomdoor/evolution-computer-use-win/releases/download/v0.6.4/evolution-computer-use-win-0.6.4.tgz"
```

### Option 3: Local checkout / development

```powershell
git clone https://github.com/thefreedoomdoor/evolution-computer-use-win
cd evolution-computer-use-win
npm install
npm run build
dsh plugin --profile desktop add "link:$PWD"
```

You can also open **Settings → Plugins → Install from folder** and choose a local folder (or call `plugin_manager` with `action: "install_bundle"` from an agent session).

If an older standalone `dsh-evolution-desktop-mode` plugin is still installed, remove it first: this package now contains that settings page, and the two use the same plugin id, so they cannot coexist.

The first start after installing runs `init` in the background: it scans program locations into an encrypted index and runs the computer-use self-test, writing a report (see [Configuration](#configuration)). Run `evolution-computer-use-win init` any time you want a full check.

> **Not adapted for other agent apps.** The MCP server itself is host-agnostic, but only DSH drives it: the plugin half, the overlay writer and the settings page are DSH-specific, and no other host has been tested.

## Quick start

1. Install the plugin as above and restart the harness. The first start scans your programs and runs the self-test; ask the agent to run `init` at any time to repeat it.
2. Ask for something in plain words, for example `看看我 B 站有没有新私信` ("check my new messages on Bilibili").
3. The agent calls `computer_use("B站")` to load that category's notes, works the page with `page_*` tools, answers, and saves what worked:

```text
computer_use("B站")                     → category notes + learned procedures
page_open("https://message.bilibili.com/")
page_read()                              → 3 unread, one from 小明
page_shot()                              → screenshot
procedure_save({ ... })                  → bilibili/看未读.json
```

Next time the same request replays that file in one `procedure_run` call.

## Configuration

```text
evolution-computer-use-win [init|serve|resume|routines|status|trace <export|distill|visual>] [options]
```

| Command | Purpose |
| --- | --- |
| `init` | Scans program locations and runs the computer-use self-test, then prints a Markdown report (`--json` for JSON). A full scan; the plugin also does this on first start. |
| `serve` | Default. Runs the MCP server on stdio. |
| `resume` | Clears the emergency stop and lets desktop control work again. |
| `routines` | Runs every `onAlarm` procedure once, for use from a scheduler. |
| `status` | Lists learned procedures and categories. |
| `trace export` | Restores one day's trace: audit jsonl (default) or a readable replay in md; reads `trace-*.trc` / `.trc.gz` as a stream, and also understands legacy `audit-YYYY-MM-DD.jsonl`. |
| `trace distill` | Turns one day's compact trace into a procedure draft JSON (only from traces where every step succeeded and can be written without loss). |
| `trace visual` | Builds and verifies a visual-diff timeline from an RGBA frame directory; `--step` rebuilds one frame, `--persist` stores keyframes/patches in the `shots/blobs` CAS. |

| Option | Default | Meaning |
| --- | --- | --- |
| `--data <dir>` | `~/.evolution-computer-use` | Data folder: procedures, browser profile, message log. |
| `--procedures <dir>` | `<data>/procedures` | Where learned procedures live; point several agents here to share them. |
| `--profile <dir>` | `<data>/browser` | Browser profile, including its logins. |
| `--desktop off\|background\|session\|foreground` | `off` | Desktop control mode at startup; `session` uses the child-session container. |
| `--name <text>` | `AI` | Companion name in the on-screen operation banner (`AI is operating`). The thought overlay never shows it. |
| `--inbox-ignore <a,b>` | none | Program names never to report in the inbox. |
| `--no-inbox` | off | Do not watch the taskbar or notifications. |
| `--no-messages` | off | Do not write `messages.jsonl`. |
| `--no-overlay` | off | Do not start the overlay helper at all. |
| `--lazy-tools` | off | Two-phase tool list: only `computer_use` and `desktop_mode` first; after `computer_use` the server sends `tools/list_changed` and lists everything (saves schema tokens). Equivalent to `EVOCU_LAZY_TOOLS=1`. |
| `--skip-selftest` | off | With `init`, scan only. |
| `--network` | off | With `init`, let the self-test reach the internet; the default uses local pages only. |
| `--json` | off | With `init`, print the report as JSON. |
| `--date <date>` | day with a trace | Date for `trace export` / `trace distill`, YYYY-MM-DD. |
| `--format <fmt>` | `jsonl` | `trace export` output: `jsonl` (same as `audit-YYYY-MM-DD.jsonl`) or `md`. |
| `--where <mode>` | `desktop` | `where` of the `trace distill` draft: `desktop`, `screen` or `session`. |
| `--session <id>` / `--tool <name>` | none | With `trace distill`, restrict to this session / tool name. |
| `--frames <dir>` `--width <px>` `--height <px>` | none | RGBA frame directory for `trace visual` (`*.rgba`, sorted by name) and the frame size. |
| `--interval <steps>` | 20 | Keyframe interval for `trace visual`. |
| `--step <n>` `--out <file>` | none | `trace visual`: write the reconstructed frame as raw RGBA. |
| `--persist` | off | `trace visual`: store keyframes/patches in the audit `shots/blobs` CAS. |
| `-h`, `--help` | | Print usage. |

`EVOLUTION_CU_NO_AUTO_INIT=1` skips the automatic scan and self-test on server start, for hosts that want to run `init` themselves. `EVOCU_IMAGE_EDGE` (256–2048) sets the full-shot long edge; `EVOCU_LAZY_TOOLS=1` equals `--lazy-tools`. Browser runtime: `EVOCU_CHROMIUM_ROOT` sets the bundled Chromium root (default `vendor/chromium`); `EVOCU_BROWSER_ALLOW_SYSTEM=1` allows system Edge/Chrome as a fallback; `EVOCU_BROWSER_HEADLESS=0` is reserved for a future headed `headedEntry` (this build ships only the headless shell); `EVOCU_BROWSER_PROXY` (or `HTTPS_PROXY` etc.) sets a proxy; `EVOCU_BROWSER_IGNORE_CERT_ERRORS=1` ignores certificate errors.

**Native fast path.** The C# source of `src/desktop/win32.ps1` first tries `scripts/native/wcu-win32-netfx.dll`: `scripts/native/manifest.json` checks both the source `sourceHash` and the DLL SHA-256; a changed source or a missing DLL falls back to `Add-Type` compilation. `WCU_DISABLE_PRECOMPILED=1` forces source; with `WCU_BACKEND_TRACE=1` stderr prints a line like `precompiled=win32`. `scripts/build-native.ps1 -Check` verifies the same manifest. The sibling `wcu-session-netfx.dll` is wired in too: `scripts/child-session-host.ps1` and `scripts/child-session-launch.ps1` load it first through the same `scripts/native-loader.ps1` (`Import-PackagedHelper -Name session`), falling back to in-script `Add-Type` when the source hash or DLL SHA-256 does not match (or `WCU_DISABLE_PRECOMPILED=1`).

The data folder after a first run:

```text
~/.evolution-computer-use/
├─ browser/                  browser profile; logins live here
├─ procedures/
│  ├─ bilibili/看未读.json
│  ├─ bilibili/看未读.v2.json   kept previous version
│  └─ bilibili/目录.md          notes for the category, ≤ 1000 chars
├─ messages.jsonl            extracted messages, one encrypted record per line; rotates to messages.jsonl.1 past 16 MB
├─ apps-index.enc            encrypted program-location index
├─ init-report.json          last full init report (plus init-report.md)
├─ startup-report.json       last startup scan/self-test result
├─ selftest/                 self-test screenshots
├─ desktop-mode.json         written by the DSH plugin; settings switches apply instantly through the loopback control bridge, and startup follows this file
├─ session-control.json      loopback control port + token while a child session runs
├─ activity.json             overlay content, written by the DSH plugin
├─ activity-settings.json    overlay position, size, opacity, lock
├─ appearance.json           banner, thought and audit panel appearance
├─ app-policies.json         per-program foreground/background rules
├─ audit/                    audit-YYYY-MM-DD.jsonl, audit-live.tsv, trace-*.trc(.gz), shots/
├─ fonts/                    uploaded fonts for the banner and panels
└─ overlay.lock              single-instance lock held by the server process
```

The plugin-written paths — `desktop-mode.json`, `activity.json`, `activity-settings.json`, `appearance.json`, `app-policies.json`, `audit/` and `fonts/` — always live at `~/.evolution-computer-use/`, whatever `--data` says.

## Tools

| Group | Tool | Description |
| --- | --- | --- |
| Browser | `page_open` | Opens a URL in the agent's own browser. |
| | `page_read` | Lists the actionable elements of the current page, paged. |
| | `page_click` | Clicks an element by the number `page_read` returned. |
| | `page_type` | Types into an input, optionally submitting. |
| | `page_press` | Presses Enter, Tab, Escape and the like. |
| | `page_scroll` | Scrolls the page or one element. |
| | `page_wait` | Waits for text or an element. |
| | `page_shot` | Screenshots the page. |
| | `page_eval` | Runs a short script in the page and returns JSON. |
| | `page_tabs` | Lists the browser's open tabs grouped by window, marking the active one. |
| | `page_switch` | Switches the active tab; `index` is the number `page_tabs` returned (from 1). |
| Desktop | `desktop` | Acts on the user's computer: `open` (app/url/path/file), `shot`, `click`, `drag`, `move`, `type`, `press`, `scroll`, `zoom`, `uia` (list/invoke/setValue/select/toggle/expand/collapse/scrollIntoView/getText/wait), `inspect`, `clipboard`, `paste`, `close`, `offscreen` / `onscreen`, `finish`, `record` / `stop` / `review`; background mode also has `displays`, `registry` (read-only), `prockill`, `notify`, `waitfor`. Only while desktop control is on. An optional `reason` is what the audit panel and log show for the call. |
| | `desktop_mode` | Switches between `off`, `background`, `session` and `foreground` at runtime. Always present, so it can turn control on; foreground needs `confirm: true`. |
| | `inspect_window` | Read-only check of which path fits a window: accessibility text (uia), screenshots, or web CDP; never clicks, moves or steals focus. |
| | `batch` | Runs several desktop input steps in one call (up to 25: click/drag/move/type/press/scroll/uia/paste/wait), with one screenshot at the end. |
| Procedures | `computer_use` | Names the program or site about to be used and returns its notes, procedure names and folder. Without arguments, lists modules, categories and faults. |
| | `procedure_run` | Runs a learned procedure; `path` is `category/name`. A desktop/screen/session procedure with `outward` steps needs an explicit `confirm: true`. |
| | `procedure_save` | Saves working steps as a procedure; without `json` it returns the full format description. |
| | `procedure_note` | Writes a category's notes: the program or site, its addresses and aliases, caveats. |
| | `procedure_routines` | Runs every `onAlarm` web procedure once, each in its own tab. |
| Setup | `init` | Scans program locations into the encrypted index and runs the computer-use self-test; returns the report. Runs automatically on first start. |
| Inbox | `inbox_read` | Reports what is waiting: taskbar flashes and notifications. Only while the inbox is on. |

The tool set is fixed once the server starts by default: switching the desktop mode adds or removes the `desktop` tool, and the server then sends `notifications/tools/list_changed`; whether `inbox_read` exists is decided at startup by `--no-inbox`; learning a procedure never changes the list. With lazy loading on (`--lazy-tools` / `EVOCU_LAZY_TOOLS=1`, the default in the DSH plugin), `tools/list` first returns only `computer_use` and `desktop_mode`, and calling `computer_use` (or any non-bootstrap tool) sends `list_changed` to expand the full list.

## Procedures

A procedure is one JSON file. The agent learns by exploring (`computer_use` → `page_*` → `procedure_save`), and later runs it with `procedure_run`.

| Field | Meaning |
| --- | --- |
| `name`, `category` | File location: `<procedures>/<category>/<name>.json`. |
| `description` | One line telling the agent when to use it. |
| `params` | Optional parameters: a map from each parameter's name to `type` (`string`, `number` or `boolean`), `required` and `description`. An `onAlarm` procedure cannot declare required parameters. |
| `where` | `"desktop"`, `"screen"` or `"session"` for a procedure that works the user's computer — background mode, foreground mode or the child-session container. Such a procedure cannot set `onAlarm`, `summary` or `messages`. A web procedure omits it. |
| `steps` | The operations, executed in order; at most 40. |
| `onAlarm` | Marks a routine for `procedure_routines` and scheduled runs. |
| `summary` | Optional template used in routine reports, e.g. `私信 {{count}} 条`. |
| `messages` | Optional mapping that writes extracted messages to `messages.jsonl`. |

Step kinds, all in the same declarative shape:

| Step | Shape | Notes |
| --- | --- | --- |
| `open` | `{"open": "https://…"}` | Opens a page in the agent's browser. |
| `click` | `{"click": <anchor>}` | Anchor: `role`, `name`, `text`, `css`, or `nth`. |
| `type` | `{"type": {"into": <anchor>, "text": "…"}}` | Replaces the field's content. |
| `press` | `{"press": "Enter"}` | A single key. |
| `wait` | `{"wait": <condition>}` | Condition: `text`, `anchor` or `url`. |
| `check` | `{"check": <condition>}` | Like `wait`, but waits up to 3 s and fails the step if not met. |
| `extract` | `{"extract": {"list": <anchor>, "fields": {…}, "limit": n}}` | Collects rows; an empty result is a failure unless the step has `allowEmpty: true`. |
| `script` | `{"script": "…", "as": "name"}` | In-page script for what declarative steps cannot reach. |

Two flags per step: `outward: true` marks a step that sends something (a message, a comment); it is never retried automatically. `allowEmpty: true` marks a step that may legitimately come back empty.

A procedure with `where` set works the user's computer instead of a page, and its steps are pixels on the screenshot (coordinates are 0–4000; a `type` step takes `x` and `y` together or not at all):

| Step | Shape | Notes |
| --- | --- | --- |
| `open` | `{"open": "微信"}` | Opens a program by name, from its window, tray icon or the Start menu. |
| `click` | `{"click": {"x": 120, "y": 240, "double": true, "right": true, "hold": 2}}` | `double`, `right` and `hold` are optional. |
| `drag` | `{"drag": {"x": 10, "y": 20, "x2": 300, "y2": 400}}` | Press at `x`,`y`, release at `x2`,`y2`; `right` and `hold` are optional. |
| `type` | `{"type": {"text": "你好", "x": 100, "y": 200}}` | The coordinates are optional: given, the field is clicked first. |
| `press` | `{"press": "return", "hold": 0.5}` | A desktop key: `return`, `tab`, `escape`, `space`, `backspace`, `delete`, `home`, `end`, `pageup`, `pagedown`, the arrow keys, `f1`–`f12`, a single letter or digit. `hold` seconds are optional. |
| `scroll` | `{"scroll": {"direction": "down", "x": 500, "y": 300}}` | Direction `up`, `down`, `left` or `right`. |
| `wait` | `{"wait": {"seconds": 2}}` | Seconds only, more than 0 and at most 60. |

```json
{
  "name": "看未读",
  "category": "bilibili",
  "description": "看 B 站消息页的未读",
  "onAlarm": true,
  "summary": "私信 {{count}} 条",
  "steps": [
    { "open": "https://message.bilibili.com/" },
    { "wait": { "text": "我的消息" } },
    { "extract": { "list": { "role": "listitem" }, "fields": { "who": { "role": "link" }, "text": { "role": "paragraph" } }, "limit": 8 }, "allowEmpty": true }
  ]
}
```

**Versioning.** Saving under an existing name stores the old file as `<name>.v<n>.json` and keeps the two most recent versions. When the newest version fails before any `outward` step ran, the kept versions are tried, newest first, and the successful one is reported as the version that worked.

**Category notes.** Each category has a `目录.md` of at most 1000 characters: which site or program it is, aliases the agent should recognise, and what to watch out for. This is what `computer_use` returns: a target is matched word by word against category names and notes, never against procedure names.

**Sharing.** Point several agents at the same `--procedures` folder and they share everything learned. The folder is plain text, so it versions cleanly in git.

## Desktop control

| Mode | What the agent can do | Your mouse and focus |
| --- | --- | --- |
| `off` | Nothing; the `desktop` tool is not offered. | Unaffected. |
| `background` | Screenshot one window and post input to it. | Unaffected. The agent works while you use the computer. |
| `foreground` | The whole screen, with the real mouse and keyboard. | Follows the agent. Needs administrator rights (UAC). |
| `session` | Uses real input on a Windows child-session desktop. | Unaffected (main mouse and keyboard untouched). |

`desktop_mode = off` turns desktop control off and is not a capability level.

### Capability levels (L0–L3)

Ordered by increasing intrusion into the user's desktop. Start from L0 by default, and only step down with a stated reason when a level does not work:

| Level | Name | What it can do | Limits |
| --- | --- | --- | --- |
| L0 | Dedicated & read-only | `page_*` operates web pages through the bundled headless Chromium (CDP); `desktop` `windows` / `shot` / `uia list` observe read-only | No input, no desktop change, no authorization; the read-only layer never clicks or types. |
| L1 | Background input | `background` mode posts click/type/scroll/UIA actions to the target window through window messages (`PostMessage`); it does not steal focus, move the pointer or touch the clipboard | Only ordinary windows that accept window messages work; elevated programs (ELEVATED) and real-input-only toolkits (Java/AWT/Swing, Tk, Chromium/Electron/Edge, WebView2, Qt, JavaFX) do not. |
| L2 | Control tree + child session | Accessible programs use the UIA control tree (invoke/setValue etc.); a fresh or stateless task can enter the `session` child-session container after the user confirms, using real input on a separate Windows child-session desktop (not the main mouse or keyboard) and can operate elevated programs | The child session needs a ready environment and cannot see windows already open on the main desktop; it does nothing when UIA has no controls. |
| L3 | Foreground authorization | `foreground` mode: the whole screen with the real mouse and keyboard | Requires the user's confirmation to enter; each L3 action first asks for authorization with a prompt tone + a non-focus-stealing notification, 15 s timeout denies by default, bound to target/action/count/duration once or session; the scene is restored after execution; lock screen/UAC/secure desktop are always refused (`L3_SECURE_DESKTOP`). |

**No claim that every program works in the background.** L1/L2 can both fail (elevated, real-input-only, no UIA controls, child-session environment not ready); state the reason for the downgrade, try the next level or ask the user, and never force it.

### L3 foreground authorization

Only when the background, the control tree, the dedicated browser and the child session all cannot finish a task that genuinely needs real foreground input, ask the user to agree to foreground mode (L3). Before entering, a prompt tone is played and a non-focus-stealing notification requests authorization; with no answer within 15 seconds the request is denied by default. A grant is bound to target, action, count and duration and can be once or session-wide. After execution the user's scene is restored (foreground window, focus, mouse, clipboard, IME, ...) and everything is audited. A user denial fails only the current step and leaves the global mode unchanged; lock screen, UAC and secure desktop are always refused.

**Child-session container (`session` mode).** This path needs a ready local environment. The session card in the settings page calls `GET /session/status` first and shows the diagnosis (`ready` / `needs-repair` / `needs-restart` / `blocked`) and every finding. "One-click repair" posts `POST /session/repair` only after you confirm in the page (`confirm: true`; it may raise UAC or require a Windows restart, and a cancelled or failed UAC is reported exactly as the API returns it — nothing restarts by itself). The preview switch calls `POST /session/preview` (`visible`), preview frame rate can be 0 / 30 / 60 / 120 (0 = no preview; 30 / 60 / 120 ride the repair request's `frameRate`), and "stop now" calls `POST /session/stop` (`confirm: true`). Do not treat the path as usable unless the diagnosis is `ready`. The host no longer installs a global `WH_MOUSE_LL` hook (it uses local rising-edge polling only while preview is visible). On startup DSH never auto-launches `session` or `foreground` mode — it safely falls back to `background` without overwriting `desktop-mode.json`, and displays a runtime-vs-saved banner in settings so you can sync on demand. Preview uses the shared-memory frame buffer (`Global\evocu_<id>_frames`; the bridge falls back to `Local\` — not visible across sessions — without `SeCreateGlobalPrivilege`): it maps only while preview is on, 0 fps means no preview and no mapping, and turning preview off or losing the child session unmaps the memory immediately.

**Status check & diagnostics (`状态检测` tab).** The settings page includes a diagnostics tab to inspect Node, `lib/`, the 3 precompiled native DLLs, the bundled Chromium runtime and desktop mode; verify or download/repair the prebuilt Chromium headless shell (not compiled from C++ source); view the latest self-test summary; and trigger an isolated, non-focus-stealing quick self-check (`POST /quick-selftest`).

Background mode in detail:

1. The agent sees the screenshot of one window. Input is posted directly to that window, so it works even when the window is covered by others.
2. `open` finds the program in this order: an open window (a minimized one is restored in place), then a tray icon, then the Start menu. A program running with neither a window nor a tray icon is not launched again, so WeChat 4.x does not get a second copy.
3. Pages are the exception: Chromium discards posted `WM_CHAR`/`WM_KEYDOWN`, so typing into an address bar or clicking inside a page does nothing. Use `open` with a `url` instead; the agent's own bundled browser is opened behind every other window over CDP (headless, without taking focus).
4. Windows of programs running as administrator cannot be reached from background mode. Switch to foreground if a program needs it.

Foreground mode takes the real mouse and keyboard for the whole session and brings the program it works in to the front; that window stays in front afterwards. It is meant for programs that refuse anything else.

**Everyday primitives (background `desktop`).** `displays` lists monitor geometry and work areas; `registry` reads the registry (read-only; `hive` is HKCU/HKLM/HKCR/HKU, `path` the subkey, `name` the value, or omit `name` to list values and subkeys); `prockill` ends processes by `pid` or `name` (system-critical ones such as `csrss`, `winlogon`, `lsass`, `services` are refused); `notify` shows a tray notification (body `text`, optional `title`, shown by a short-lived child so the helper never blocks); `waitfor` waits until a window whose title contains `text` appears (`seconds`, default 10, max 60). `uia` returns text only unless `shot: true`; `uia list` defaults to 120 controls and caps at 500; `uia op=wait` waits for a control to appear or disappear (`value="gone"`). All of these go through the same stop/audit channel.

**Stopping.** Press Esc twice within half a second, or click the stop button on the banner the agent shows while it works. The `desktop-stopped` file then stays in the data folder, every desktop operation is refused, and nothing resumes until `evolution-computer-use-win resume` clears it. A stop during a running call takes effect at the next step.

### Per-app policies

The four modes above are the global setting. `app-policies.json` — edited under "Per-app" in the plugin settings — adds rules for single programs. A rule matches one of:

| `match` | Matches |
| --- | --- |
| `exe:Weixin.exe` | The program's executable, case-insensitive; `exe` and `exe.exe` are treated as the same name. |
| `app:微信` | The program name the agent passes to `open`. |
| `title:无标题 - Notepad` | The window title, for documents that share one executable. |

The first matching rule wins; programs without a rule follow the global mode. `mode: "foreground"` starts the administrator helper (UAC) before that program is touched — refusing the prompt fails that operation, and the global mode stays where you put it. `mode: "background"` keeps that program's operations in background even when the global mode is foreground, so only its own window is captured instead of the whole screen. `mode: "session"` routes that program through the child-session container (the only child-session path, not the main desktop session); it also leaves the main mouse and keyboard alone. Leaving a program that borrowed the foreground helper stops the helper again.

The settings page lists visible windows with thumbnails, OBS-style: pick one and the rule is filled with its `exe:` name (or `title:` for a document window).

A saved procedure replays in the mode it was recorded with (`where: "desktop"` is background, `"screen"` is foreground, `"session"` is the child-session container); per-app rules do not reroute procedure runs.

**Replay guards.** A `where`-desktop/screen/session procedure that contains `outward` steps needs `confirm: true` on `procedure_run`; otherwise it is refused and the steps that would send or click are listed. When such a procedure is saved and its first `open` matches the currently bound program, `window: {exe, title}` is recorded; a replay verifies it right after the `open` step and refuses to continue if a different program is in front. `app-policies.json` also accepts an optional `perception` (`uia`, `screen` or `browser`), which `inspect_window` surfaces as advice for that program.

## Overlays and appearance

Three windows can appear while the agent works on this machine: a banner at the top, a thought panel in the top right and an audit panel to its left. All three are drawn by a small WinForms helper and are click-through unless unlocked. While background input is used, the same helper also draws a DSH pointer at each mouse action; it sits above the target window but below any app covering that window. Windows is asked to keep the overlays out of captures (`SetWindowDisplayAffinity` with `WDA_EXCLUDEFROMCAPTURE`): a window screenshot never contains them, though a full-screen capture may still include them on some systems. Configure them on the DSH plugin settings page or by hand in `~/.evolution-computer-use/appearance.json`; every field falls back to its default, so a missing or broken file changes nothing.

### Foreground-request sound

When the agent's reply or a desktop tool error explicitly asks the user to switch to foreground mode (for example, when background mode cannot reach an elevated app or an app that only accepts real input), the settings page plays a cue so the user notices. The "Sound" tab toggles it, picks one of three built-in tones (chime / soft / alert), sets the volume, or uploads a custom WAV (up to 2 MB, 8–96 kHz, 0.05–15 s, mono or stereo). Settings live in `~/.evolution-computer-use/foreground-sound.json` and the uploaded file in `~/.evolution-computer-use/foreground-sound/custom.wav`. Detection filters negations ("no foreground needed" stays silent) and applies a 4 s global and 15 s per-session cooldown so one request rings once.

### Banner

The capsule at the top says `DSH正在操作{app}`: `{app}` is the program's executable without `.exe`, or the name the agent passed to `open`; with neither, the text is just `DSH正在操作`. Beside it are the hint `连按两下 Esc 停下` and a stop button. It appears with the first desktop or page tool call and fades after 30 seconds without an action and 20 seconds after the turn ends.

Settings: the four labels; width (`0` fits the text) and height 28–120; opacity 20–100 %; position `top-left`, `top-center`, `top-right` or `custom` with `x` and `y`; colors for background, text, hint, dot, stop button, stop label and border (`#AARRGGBB`, picked from a palette); three fonts with family, size and bold; and layout `align`, `offsetX`, `offsetY`, `gap` and `padding`. Any installed family works, or upload `.ttf`/`.otf` files in the settings — they are copied to `~/.evolution-computer-use/fonts/`. An unknown family falls back to Microsoft YaHei UI, then Segoe UI.

### Thought panel

The dark panel in the top right shows the current step, what it is doing, and the live reasoning and reply below. It is read-only and click-through by default.

**When it shows.** Only while the agent is actually working on this machine: a turn starting, or plain thinking and coding, shows nothing. The panel appears on the first computer or page tool call (`desktop`, `page_*`, `computer_use`, `procedure_*`, `inbox_read`, `desktop_mode`), with the reasoning that streamed before that call stitched back in. It retracts after 30 seconds without an action, and 20 seconds after the turn ends.

**Settings.** On/off, position (four corners or custom with x/y), width 240–1600, height 160–1600, opacity 20–100 %, click-through lock, colors and fonts. Changes apply immediately.

### Audit panel

A second panel sits to the left of the thought panel, top edges aligned, and lists the last 40 actions: time, success or failure, action, program and detail — `点击 (412,238)`, `双击 (412,238)`, `右键 (412,238)`, `拖动 (12,34)→(90,120)`, `按键 Ctrl+S`, `输入 12 个字`, `滚动 ↓`, `打开 微信`, `关闭 记事本`, `截图` — followed by the reason the agent gave for that step.

Settings: on/off; position (`left-of-thought` by default, four corners or custom with x/y); width, height and opacity; click-through lock; visible row count (default 12); show time, reason and screenshot toggles; colors for background, border, text, muted text, accent, reason and the screenshot tag; and two fonts. The panel reads `audit-live.tsv` once a second; that file keeps the newest 40 rows, newest last.

### Audit log

Every desktop action appends one JSON line to `~/.evolution-computer-use/audit/audit-YYYY-MM-DD.jsonl`: `at`, `session`, `turn`, `tool`, `action`, `app`, `exe`, `title`, coordinates, flags, key and modifiers, text, direction, seconds, `ok` and result, the reason, and the relative screenshot path. **Typed text is never stored in clear**: `text` holds only `‹已隐去 N 字›`, and `page_read`, `page_eval`, `inbox_read` and desktop `clipboard` results hold only `‹内容已隐去 N 字，不入审计›`. The reason is the `reason` parameter of the tool call or procedure step; without one, the last paragraph of the agent's thinking in `activity.json` is used, cut at 500 characters.

The same action also writes a compact trace to `audit/trace-YYYY-MM-DD.<seq>.trc` (NDJSON, segmented at 512 KB or 2048 steps; old segments are cold-stored as `.trc.gz`; `trace export` streams them back and restores the same-shaped jsonl, or a readable `--format md`). `trace distill` turns a fully successful trace into an editable procedure draft; `trace visual` builds and verifies a visual-diff timeline from an RGBA frame directory, with keyframes and patches in `audit/shots/blobs/<sha256-16>.rgba`.

Retention defaults: 7 days, 500 MB of screenshots, 5,000 entries. Screenshots can be switched off. The folder can be deleted at any time while the server is stopped.

The thought and audit panels are two halves joined by one file, `activity.json`:

| Half | Where | Role |
| --- | --- | --- |
| Writer | this package's built-in DSH plugin (`plugin/lib/index.js`) | Subscribes to DSH's `agent/assistant-stream`, `session/event` and `tools/execute`, and writes the reasoning, reply and steps atomically. |
| Reader | this package, `src/desktop/overlay.ts` | Reads `activity.json` once a second and feeds it to the WinForms overlay drawn by `scripts/windows-takeover.ps1`. |

The split exists because a plain stdio MCP server cannot see the host's session events; this package's plugin half supplies the writer. `--no-overlay` skips the whole subsystem.

## Inbox

Every two seconds the server checks for flashing taskbar buttons and notifications, keeps an excerpt of at most 60 characters, and after ten seconds of quiet reports one line per program. It never reads message contents: `inbox_read` does that when the agent decides to look. Programs are named by their own description, not by the window title. Nothing is written to disk, `--inbox-ignore` silences chosen programs, and without the Windows notification permission the inbox records a fault instead.

## Message log

When a procedure declares a `messages` mapping, every extracted row becomes one record in `messages.jsonl`. The mapping names, for each slot, the row field or template that fills it: `accountId`, `conversationId`, `messageId` and `content` are always needed, `speakerId` except when `outgoing` is true, and `speakerName`, `conversationName` and `occurredAt` are optional; `channel` and `conversationType` (`private` or `group`) are fixed on the mapping itself. A row missing an identity field, or holding a value that is not a plain single line, is skipped and counted; `content` is truncated, and an `occurredAt` that does not parse becomes the current time. Records are de-duplicated by channel, conversation and platform message id, including ids already in the file; a failed write never fails the procedure, and routine runs are not logged. `--no-messages` turns the log off. Records are encrypted line by line with AES-256-GCM (key derived from this machine's identity; older plaintext lines still decode), and the file rotates to `messages.jsonl.1` past 16 MB; de-duplication also looks at the rotated copy.

## Files

| Path | Contents |
| --- | --- |
| `<data>/browser/` | Browser profile, including the agent's logins. Never share, sync or commit it. |
| `<data>/procedures/` | Learned procedures and category notes. |
| `<data>/messages.jsonl` | Extracted messages, encrypted line by line (AES-256-GCM); rotates to `messages.jsonl.1` past 16 MB. |
| `<data>/apps-index.enc` | Encrypted program-location index (`apps-index.enc` header, AES-256-GCM). Deleted or corrupt files are rebuilt on the next scan. |
| `<data>/init-report.json` / `.md` | The last full `init` report. |
| `<data>/startup-report.json` | The last automatic startup scan and self-test result. |
| `<data>/selftest/` | Screenshots taken by the self-test. |
| `<data>/desktop-mode.json` | Written by the DSH plugin at the fixed path `~/.evolution-computer-use/desktop-mode.json`, so `--data` does not move it; a settings switch applies instantly through the loopback control bridge (`POST /desktop-mode` on the port in `session-preview-control.json`) and writes the file, and startup follows the saved file. |
| `<data>/activity.json` | What the overlay shows; the plugin writes it at that fixed path. Set `EVOCU_ACTIVITY_FILE` if the server must read another file. |
| `<data>/activity-settings.json` | Overlay position, size, opacity and lock; written and read by the plugin at the fixed path. |
| `<data>/appearance.json` | Banner, thought panel and audit panel appearance; plugin-written at the fixed path. Missing keys fall back to defaults. |
| `<data>/app-policies.json` | Per-program foreground/background rules; plugin-written at the fixed path. |
| `<data>/audit/` | `audit-YYYY-MM-DD.jsonl`, `audit-live.tsv`, `trace-YYYY-MM-DD.<seq>.trc(.gz)` and `shots/` (including the `shots/blobs/` visual-diff CAS); at the fixed path `~/.evolution-computer-use/audit/`. |
| `<data>/fonts/` | Uploaded `.ttf`/`.otf` fonts used by the banner and the panels. |
| `<data>/overlay.lock` | Single-instance lock held by the server process; the file holds its PID. |
| `<data>/desktop-stopped` | Present only while the emergency stop is engaged. |
| Screenshots | System temporary folder; deleted as soon as the model has read them. |
| Recording frames | System temporary folder (`evolution-cu-record-*`); kept until the next recording starts or desktop control is turned off, because `review` still reads them. |

## Security and risks

- **Platform rules still apply.** Automation can trip risk controls or violate a site's terms. Use a dedicated account where that matters, and do not assume a learned procedure cannot be detected.
- **An account's permissions are the procedure's permissions.** A procedure can send messages or comments if the account can. Put those limits in the agent's instructions, and mark sending steps `outward`.
- **Desktop control sees what is on screen.** While it is on, the agent can read any window it opens and use accounts already signed in on this PC. Turning it off and restarting withdraws that.
- **The audit log leaves a trace, but not what was typed.** `audit/` records which program the agent touched, where it clicked, and the reason and result; typed text is stored only as `‹已隐去 N 字›`, and page/inbox/clipboard results as `‹内容已隐去 N 字，不入审计›`. Entries default to 7 days; screenshots can be turned off in the settings, and the whole folder can be deleted while the server is stopped.
- **The local settings API refuses cross-site writes.** Its write routes check `Sec-Fetch-Site`/`Origin`; cross-site POST/DELETE (for example another page silently switching desktop mode, uploading or deleting fonts) gets a 403.
- **The message log is encrypted at rest.** Each line of `messages.jsonl` is encrypted with AES-256-GCM from a machine-derived key (older plaintext lines still decode) and rotates to `messages.jsonl.1` past 16 MB.
- **The new primitives have real effects.** `registry` is read-only; `prockill` really ends processes (system-critical ones are refused); `notify` shows a notification; `waitfor` only watches windows. All run inside the desktop stop/audit channel.
- **The browser debug-port file is only removed once stale.** `DevToolsActivePort` is deleted only when it has gone unanswered for more than 30 seconds, so a freshly started browser's file is not mistaken for a dead one.
- **The browser profile is a credential store.** Any local program that can read `<data>/browser/DevToolsActivePort` can drive the signed-in browser. Do not run untrusted programs as the same Windows user.
- **The bundled browser runtime is verified.** The bundled Chromium manifest, entry SHA-256 and archive SHA-256 are checked; a missing or mismatching runtime fails with a clear error and repair hint instead of silently falling back to a system browser (system Edge/Chrome is allowed only with explicit `EVOCU_BROWSER_ALLOW_SYSTEM=1`).
- **A procedure is code-adjacent.** `script` steps run in the page's origin with the agent's session. Read a shared procedure before running it.

## Multiple agents

- Share `--procedures` to let several agents learn into one library.
- Give each concurrently running agent its own `--profile`; two browsers cannot share a profile at once.
- The desktop has no cross-process lock, so run one agent against it at a time. Two agents' calls would interleave real mouse and keyboard input, and nothing in the system stops either of them.
- **Coming from dsh-world:** copy `procedures/` and `browser/` (with the browser closed). `onAlarm` procedures move from the archive database to `procedure_routines` or a scheduled `evolution-computer-use-win routines`, and extracted messages land in `messages.jsonl` instead of `archive.sqlite`.

## Development

```powershell
npm install          # once
npm run typecheck    # tsc --noEmit
npm test             # node --test
npm run build        # emit lib/
```

The test suite has 1,020 cases (1,018 pass, 2 env-gated live tests skipped) and covers the MCP protocol and lazy tools, semantic delta / perceptual hash / fast-loop caching, assertion batching (`batch` / `page_batch`) and micro-macros, the procedure format and library, appearance and policy parsing, audit redaction, message encryption, the settings API's cross-site guard, the native desktop primitives, background modifier guards and safe boot fallback, the desktop driver against a fake helper, the session container, trace codec, visual diff, and the foreground-request sound. `npm run prepack` runs typecheck and build before publishing; GitHub Actions (`.github/workflows/ci.yml`) runs typecheck and build (test is advisory because some cases need an interactive desktop).

## Update notes

See [CHANGELOG.md](CHANGELOG.md) for the full release notes.

**0.6.4**: fixes child-session diagnostics and one-click repair for stripped Win11 images (detects and restores disabled/stopped `SessionEnv`, `UmRdpService`, `LanmanServer`, `VaultSvc`; warns on empty/invalid `LocalMachine\Remote Desktop` TLS cert store; scopes `PendingFileRenameOperations` restart checks to RDP binaries); adds dynamic `RDPPort`, `Reset-RdpClientState` (prevents `E_FAIL`), `8s` L1 timeout, `EnableAutoReconnect = $false`, `ID=1026` fast-fail polling and timeout snapshots in `child-session-host.ps1`; adds `previewBusy` loading/dedupe feedback to the Settings preview button.

**0.6.3**: shows the top capsule banner `DSH正在操作专用浏览器` during `page_*` calls (no focus steal, no full-screen border, 8s idle auto-hide, explicit `capsule.TopMost = true`); adds an on-demand GUI Chromium installer (Chrome for Testing `159.0.8154.112` into `~/.evolution-computer-use/chromium-headed/`, surviving plugin upgrades and keeping the Release tarball lean) plus a live headless/headed toggle in Settings that preserves the same `profileDir` and logins.

**0.6.2**: adds visible text-line delta (`diffTextLines`) to `page_delta` / `page_batch`; guards `page_eval` against uninvoked arrow/function expressions returning `undefined`; documents `observe: "delta" | "none"` on `desktop`; includes `ff10982` (stops red-alarming `DevicePasswordLessBuildVersion=2` on local `PasswordProvider` accounts). Verified on Win11 VM with real `deepseek-flash` LLM (T1–T3 totals): turns `25→16` (`20→16` vs `0.6.0`), images `2→0`, `promptTokens` `740K→444K` (T3: `10→5` turns, 0 PNG, `−51.9%` tokens).

**0.6.1**: turn-reduction patch driven by real LLM (`deepseek-flash`) A/B results: `page_batch` explicitly marks its trailing delta so models skip redundant `page_read` calls and nudges bare `wait` > 2s toward `expect` / conditional `wait`; `desktop(open)` supports `observe: "none" | "delta"` (`delta` lists UIA controls and sets the baseline with 0 screenshots); `batch` adds a concrete UIA combo example.

**0.6.0**: semantic delta diff (`src/shared/delta.ts`), perceptual block hash and dirty-region bounding box (`src/shared/perceptual.ts`), browser `page_delta` with an idempotent `MutationObserver` fast-loop cache (`src/browser/fastLoop.ts`), browser action chunking `page_batch` (`src/browser/pageBatch.ts`); upgraded desktop `batch` (`expect`, `optional`, `outward` hard stop, `abortOnPopup` new-window detection); `desktop` `observe: "none" | "delta" | "crop" | "full"` with `UiaRow` emitting `ValuePattern` values; built-in non-outward micro-macros (`microMacro.ts`) and A/B benchmark aggregator (`benchMetrics.ts`). Local tool-layer scripted benchmarks (no LLM in loop) measured −78.59% round-trips, −89.29% latency, −100% screenshots, and −74.0% average text bytes.

**0.5.0**: browser control now uses a bundled, pinned Chromium headless shell (159.0.8154.112, own profile, headless by default, fully built-in CDP) with system Edge/Chrome only as an explicit `EVOCU_BROWSER_ALLOW_SYSTEM=1` fallback; L3 foreground authorization; child-session container (`session` mode) with the global `WH_MOUSE_LL` hook removed; pure background `PostMessage` `Desk.Key` guard (`MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND` with zero-focus hints); `resolveBootDesktopMode` safe boot fallback (never auto-starts `session`/`foreground`); Settings `状态检测` diagnostics tab (prebuilt Chromium hash check/download, latest selftest summary, isolated quick self-check) and runtime-vs-saved fallback banner; background primitives `displays` / `registry` / `prockill` / `notify` / `waitfor`, `trace` / visual diff CAS, precompiled native DLL fast path, and foreground-request sound.

## Design notes

Two experiments decided the procedure format; both report summary data, and the scripts were never committed:

- **JSON plus in-page scripts won.** Pure JSON, JSON + scripts, and whole scripts all survived equally often (9 / 8 / 9 of 25 end-to-end), but JSON + scripts repaired best (20/20) and kept paging cheap. That form is what `procedure_save` writes.
- **Silent failures, not crashes, were the costlier problem.** In the first round the three formats reported "done" on a wrong replay 90, 110 and 90 times; in the second round's base branch, 105. Treating an empty result as a named failure, with an explicit `allowEmpty` opt-out, took the second-round count to zero.
- **Repairs broke old pages.** About half of the repairs in the first round broke the previous page, because sites roll out redesigns gradually. Falling back to the two kept versions before anything outward ran cut that from 9 to 0 and raised end-to-end success from 9/25 to 16/25.

## License and credits

MIT. Both upstream projects are MIT too, and `NOTICE.md` records the merge:

- [chenkezhen480/evolution-computer-use](https://github.com/chenkezhen480/evolution-computer-use) — the desktop takeover, the procedure format, the browser layer.
- [Yu-tao-Li/dsh-computer-use-win](https://github.com/Yu-tao-Li/dsh-computer-use-win) — the Windows MCP layout, the native helper, the DSH packaging.

This repository is the DSH edition of both, maintained by [thefreedoomdoor](https://github.com/thefreedoomdoor) (Copyright (c) 2026 thefreedoomdoor). It is not adapted for other agent applications.
