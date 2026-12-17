# T3 验收证据：设置页「打开预览」fps=0 拦截与 not-running 复位（2026-12-17）

- 任务：tree-2c3e82de0b891c69 / i-t3（Session 验收修复）
- 涉及产品文件：`plugin/lib/client.js`（仅此一个）；新增测试：`tests/pluginClientPreview.test.ts`
- 证据截图：`docs/design/acceptance/evidence/session-container/t3-real-settings-fps0-click.png`、`t3-real-settings-fps30-click.png`

## 1. 代码改动

- `plugin/lib/client.js:190` `togglePreview`：
  - `L191` `setError('')`、`L192` `setNotice('')`（新增：清掉上一次成功提示，避免 `not-running` 报错时旧提示仍显示）。
  - `L193-197` 当帧率为 0 时直接 `setNotice('当前帧率为 0（不预览），请先选择 30/60/120 fps')` 并 return，不调用 `fetch`。
  - `L198` 正常帧率 POST `/session/preview`，body `JSON.stringify({ visible, fps: targetFps })`，`content-type: application/json`。
  - `L207-210` 收到 `data.status === 'not-running'` 时 `setPreview(false)` 并 `setError(data.message || '切换子会话预览失败')`，按钮回到「打开预览」。
  - `L212` 网络异常时保留「切换子会话预览失败：本机接口没有响应」。
- `tests/pluginClientPreview.test.ts`（455 行，仅 `node:test` + `node:assert/strict`，无新框架）：用 `node:vm` 加载真实 `plugin/lib/client.js` 工厂并自建迷你 React 运行时 + fetch stub 挂载 `SessionPanel`。
  - `L319` 正向：fps=0 点「打开预览」不发 `/session/preview`，role=status 精确为「当前帧率为 0（不预览），请先选择 30/60/120 fps」，无 alert，按钮仍为「打开预览」。
  - `L342` 边界：fps=30 正常 POST `{visible:true,fps:30}`，status「已打开子会话预览（30 fps）。」，按钮变「关闭预览」；再点关闭 POST `{visible:false,fps:30}`，status「已关闭子会话预览。」。
  - `L379` 拒绝路径：打开时收到 `{ok:false,status:'not-running',message:'当前没有正在运行的子会话。'}`，按钮复位「打开预览」并保留 alert 文案。
  - `L398` 拒绝路径：已打开后关闭遇 `not-running`，同样复位且旧成功 notice 清空。
  - `L425` `not-running` 缺 message 时回退「切换子会话预览失败」。
  - `L441` 网络失败：保留「切换子会话预览失败：本机接口没有响应」，按钮不变成「关闭预览」。

## 2. 门禁命令与结果（2026-12-17）

| 命令 | 结果 |
| --- | --- |
| `node --check plugin/lib/client.js` | 退出码 0 |
| `node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/pluginClientPreview.test.ts` | tests 6 / pass 6 / fail 0 |
| `node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/pluginRoutes.test.ts tests/wave3Integration.test.ts` | tests 28 / pass 28 / fail 0 |
| `node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/sessionWiringIntegration.test.ts`（附加） | tests 16 / pass 16 / fail 0 |
| `npm run typecheck` | 退出码 0 |
| `git diff --check` | 退出码 0，无输出 |

未运行 `npm run build`（红线：会删除 `lib/`）；未 commit/push。

## 3. 真实 DSH 设置页点击实测

### 3.1 当前运行中 GUI `http://127.0.0.1:10677` 的阻塞

未能安全点击当前 10677 GUI，原因如下（如实记录，未伪造）：

- 认证为 Electron 主进程注入的 desktop secret（cookie `dsh-desktop-session` 经 IPC 注入，不落盘、不进入外部浏览器 cookie jar），外部 Chrome 无法登录。
- Electron 未开启 remote-debugging，无 CDP 端口（本机仅 10677 与 18787 监听）。
- 本仓库 helper `uia list` 对 DSH 窗口仅返回 17 个原生控件，无 Chromium 网页内容（可访问性未开启）；`desktop shot` 返回 1x1（窗口在后台）。
- 不能重启用户正在运行的 DSH；红线禁止向用户主桌面投真实输入。

### 3.2 替代实测：隔离 DSH web 实例 + 真实 headless Chrome 点击

使用隔离数据目录启动同一版本 DSH web（端口 4799，`DSH_HOME=%TEMP%\t3-dsh-home`、`EVOCU_DATA_DIR=%TEMP%\t3-evocu-data`），通过日志中的登录 token 链接在临时 headless Chrome（CDP 9333）登录；在真实插件详情页的「外观设置 → 子会话环境与预览」卡片中，用 CDP `Input.dispatchMouseEvent` 真实鼠标点击，非直接调用函数。

1. **fps=0（正向拦截）**：把 select 设为 0（不预览）并触发 change，点击「打开预览」中心坐标 (765.5, 502)。
   - 页面 role=status 显示精确文案「当前帧率为 0（不预览），请先选择 30/60/120 fps」，role=alert 为空，按钮仍为「打开预览」。
   - Network 资源无 `/session/preview` 请求（仅有既有的 `/api/session/list`、`/api/session/create`、`/api/dsh-evolution-desktop-mode/session/status`）。
   - 截图：`t3-real-settings-fps0-click.png`（119315 bytes），已目视确认 select 为 0（不预览）且提示可见。
2. **fps=30（边界 + not-running 复位）**：把 select 设为 30 fps，点击「打开预览」中心坐标 (765.5, 502)。
   - Network 记录 `POST http://127.0.0.1:4799/api/dsh-evolution-desktop-mode/session/preview`，body `{"visible":true,"fps":30}`，返回 HTTP 400 `{"ok":false,"status":"not-running","message":"当前没有正在运行的子会话。"}`。
   - 页面按钮保持/回到「打开预览」，role=alert 显示「当前没有正在运行的子会话。」，role=status 为空。
   - 截图：`t3-real-settings-fps30-click.png`（118021 bytes），已目视确认红色错误文案与「打开预览」按钮。
3. **真实页面成功路径（200 打开/关闭预览）不可达**：隔离环境显示「子会话环境需要重启 Windows 后生效」，且没有正在运行的子会话，因此真实页面只能验证到 400 not-running；成功打开/关闭由单元测试 `L342` 覆盖。

## 4. 副作用与清理（如实披露）

- 隔离实例启动后，真实 `~/.evolution-computer-use` 出现非破坏性启动写入：`startup-report.json/md`（16:21:00）、`apps-index.enc`（16:20:58）、`overlay.lock`（16:22:59）；另有 `activity.json`（16:19:10）。原因是 MCP 入口 `lib/cli.js` 只认 `--data`（默认 `~/.evolution-computer-use`），`EVOCU_DATA_DIR` 仅被 `plugin/lib/routes.js:46` 读取，因此隔离实例的启动检查写到了真实目录。未修改任何配置；用户自己运行的 DSH 插件也可能产生同类写入，无法完全归因。
- 测试结束后已停止隔离 DSH web 与临时 headless Chrome，4799/9333 仅剩 TIME_WAIT 无 LISTEN；已先 `cmd /c rmdir` 解除 junction（仓库完整）再清理 `%TEMP%` 下的临时 profile/数据/脚本。

## 5. 遗留风险

- 当前 10677 GUI 仍需用户在真实桌面中人工点击复核（或由用户在 DSH 内提供可操作会话）。
- 隔离实例运行期间对 `~/.evolution-computer-use` 的启动写入是既有 `lib/cli.js` 行为（非本次改动引入），若后续要彻底隔离，需要给 MCP 入口传 `--data` 或让它读取 `EVOCU_DATA_DIR`。
- fps=0 提示走 notice（role=status）而非 error（role=alert），与既有成功提示共用区域；UI 上可见，测试按 role=status 断言。
