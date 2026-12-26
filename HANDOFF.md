# HANDOFF — evolution-computer-use-win

> 交接时间：2026-12-26（Asia/Shanghai）。新会话先读 [AGENTS.md](AGENTS.md)，再看本页现状。
> 仓库：`D:\evolution-computer-use`，分支 `feat/session-container`，版本 **`0.5.0`**，远端 `fork`（`thefreedoomdoor/evolution-computer-use-win`）。

## 1. 一分钟现状

| 项 | 状态 |
| --- | --- |
| 当前版本 / 分支 | `0.5.0` · `feat/session-container`（准备合回 `main` 后打 `v0.5.0` tag） |
| 门禁 | `typecheck` 0、`build` 0、全量 `npm test` **1,000+ tests（2 个需真实环境变量的 live 用例 skipped，0 fail）** |
| 最近交付 | 内置 Chromium 运行时（159.0.8154.112）元数据入库；L3 前台授权；`Desk.Key` 纯后台 `PostMessage`（禁修饰键）；子会话移除全局 `WH_MOUSE_LL` 钩子；`resolveBootDesktopMode` 启动防误启回落；设置页「状态检测」页签（校验/安装浏览器、最近自测摘要、隔离快速自检）与「当前运行时 vs 已保存」提示条；后台修饰键零焦点替代建议与 `preflightDesktopProcedure`；Win11 VM 验收（`docs/design/acceptance/vm-real-test-2026-12-26.md`） |
| 遗留 `BLOCKED` | 多屏 / 非 100% DPI 真机验收、`ISCC.exe`（Inno Setup）安装包实际编译、带测试账号密码的子会话动态回归 |
| 远端 | `fork` = `thefreedoomdoor/evolution-computer-use-win`（唯一推送目标）；**不要推 `origin`**、不 force push、不 `npm publish` |

## 2. 关键不变量（别破坏）

- **改 `src/` 不改 `lib/`**；改完 `src/` 自动执行 `npm run build`，但不重启 DSH 宿主（重启由用户操作）。
- **`src/desktop/win32.ps1` 保持纯 ASCII 且无 UTF-8 BOM**；改 C# 块后要重跑 `scripts/build-native.ps1` 并同步 `tests/nativeLoader.test.ts` 的 `sourceHash`。
- **后台零干扰**：`Desk.Key` 严禁 `AttachThreadInput` / `SetKeyboardState` / `SendInput`；修饰键必须报 `MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND`。
- **启动防误启**：`resolveBootDesktopMode()` 遇 `desktop-stopped` 停机；保存为 `session` / `foreground` 时启动阶段安全回落 `background`（`remember: false`，不改写用户 `desktop-mode.json`）。
- **子会话不装全局钩子**：`scripts/child-session-host.ps1` 严禁引入 `SetWindowsHookEx(WH_MOUSE_LL)`。
- **不碰真实用户环境**：测试必须隔离 `EVOCU_DATA_DIR`，不投真实桌面输入。

## 3. 常用命令

```powershell
npm run typecheck    # 类型检查
npm run build        # 清 lib/ 再编译，禁止与测试并行
npm test             # node --experimental-strip-types + node:test 全量
git diff --check     # 空白/换行检查
```

## 4. 下一步建议

1. 把最新构建打包回 Win11 VM 复测一轮 `selftest`（验证 `526c1fe` 后的 13/13 `ok=true`）以及「状态检测」新增的 `运行快速自检` / `POST /browser/install` 与提示条。
2. 补齐剩余 3 个 `BLOCKED` 验收项（多屏/高 DPI、Inno Setup 出包、子会话动态回归）。
3. 验收通过后将 `feat/session-container` 合回 `main`，推 `fork` 并打 `v0.5.0` tag。
