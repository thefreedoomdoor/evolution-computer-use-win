# cyble 多鼠标 —— 交接文档

> 交接时间：2026-12-02 13:2x（本地）
> 交接人：lead（DSH root agent）
> 接手场景：在 Antigravity 中继续，重点是能自动化打开/关闭 DSH，并继续完成剩余验收。

---

## 0. 一句话现状

分支 `cyble`，代码基线为 A16 size-proof 提交 `856d01ed4490e13dc79d37133d6f7cbffc81b5c7`（其后只有 `docs:` 交接提交，均已在 fork）。13 项验收中 12 项已完成，**只剩 A16（网页 `page_*` 真实操作驱动虚拟指针 + 子 Agent 审计）需要真机复测**；Q3（严格 60fps 像素核验）、Q4（十个真实子 Agent）、Q5（网页物理指针，与 A16 同一件事）仍未完成。

DSH 已于 2026-12-02 13:16:50 完整重开，宿主 PID 5192，GUI `http://127.0.0.1:6426`，**已加载 A16 的 size-proof 构建**（lib 构建时间 12-01 22:29，早于宿主启动）。所以现在就可以直接做 A16 真机复测，不需要再重启。

门禁复跑（2026-12-02）：`TYPECHECK=0 FULL=0`，全量 886 tests / 884 pass / 0 fail / 2 skipped / 52878ms。

---

## 1. 环境与仓库

| 项 | 值 |
| --- | --- |
| 仓库 | `D:/evolution-computer-use` |
| 分支 / HEAD | `cyble` / `856d01ed4490e13dc79d37133d6f7cbffc81b5c7` |
| fork（唯一可推） | `https://github.com/thefreedoomdoor/evolution-computer-use-win.git` → `refs/heads/cyble` |
| origin（禁止推） | `https://github.com/chenkezhen480/evolution-computer-use.git` |
| Node / npm | `D:\Program Files\nodejs\node.exe` v24.21.0 / npm 11.19.0 |
| DSH 可执行文件 | `D:\harness-desktop\DeepSeek Harness.exe` |
| DSH checkout | `D:\harness-desktop\resources\app.asar\dsh` |
| 当前 GUI | `http://127.0.0.1:6426`（每次重启会变） |
| 插件安装 | `C:\Users\freezingcold\.dsh\profiles\desktop\node_modules\evolution-computer-use-win`（junction → 仓库根） |
| profile patch | `C:\Users\freezingcold\.dsh\profiles\desktop\cordis.patch.yml` |
| 用户数据目录 | `C:\Users\freezingcold\.evolution-computer-use` |

工作区未提交内容（交接时）：

- `M docs/design/cyble-multi-mouse-implementation-plan.md` —— 本次交接时补的 §62 记录，随交接提交。
- `?? PROJECT-CARDS.md`、`?? docs/design/acceptance/` —— 本地记录，**刻意不入库**。

---

## 2. 自动化打开 / 关闭 DSH

### 2.1 进程结构（2026-12-02 13:23 实测）

```
PID 6140  «launcher»        "D:\harness-desktop\DeepSeek Harness.exe"                     （无参数）
 ├ 5192   «host»            "…DeepSeek Harness.exe" --expose-internals …dsh-desktop-host\lib\index.js …
 │  ├ 15188 «arbiter broker»  "…DeepSeek Harness.exe" -e "\"use strict\";…"                （13:17:22 起）
 │  └ …     «subagents»       --experimental-vm-modules …dsh-subpro…
 ├ 27156  --type=gpu-process
 ├ 18068  --type=utility  (network.mojom.NetworkService)
 ├ 17800  --type=renderer
 └ 17600  --type=utility  (audio.mojom.AudioService)
```

**判定规则**：存在 `Name -eq 'DeepSeek Harness.exe'` 且 `CommandLine -like '*--expose-internals*'` 的进程，就是 DSH 宿主；它的 `ParentProcessId` 就是启动器（launcher）。

### 2.2 GUI 端口识别（实测判别式）

宿主会监听两个 `127.0.0.1` 端口：

| 端口（本会话） | 角色 | 探测结果 |
| --- | --- | --- |
| 6426 | Web GUI | `GET /` → **401**；`GET /p/http://example.com` → 404 |
| 47477 | 预览代理（Redline） | `GET /` → 404；`GET /p/http://example.com` → **200 text/html** |

判别式：**`GET /p/http://example.com` 返回 200 的是预览代理，另一个就是 GUI。**

```powershell
$hostProc = Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" |
            Where-Object { $_.CommandLine -like '*--expose-internals*' } | Select-Object -First 1
$ports = Get-NetTCPConnection -State Listen |
         Where-Object OwningProcess -eq $hostProc.ProcessId |
         Select-Object -ExpandProperty LocalPort
foreach ($p in $ports) {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 ("http://127.0.0.1:{0}/p/http://example.com" -f $p)
    if ($r.StatusCode -eq 200) { "PREVIEW=$p" } else { "GUI=$p" }
  } catch { "GUI=$p" }   # 404/401 都抛异常，视为 GUI
}
```

### 2.3 打开

```powershell
Start-Process -FilePath 'D:\harness-desktop\DeepSeek Harness.exe'
# 等宿主就绪（最多 60s）
$deadline = (Get-Date).AddSeconds(60)
do {
  Start-Sleep -Milliseconds 500
  $h = Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" |
       Where-Object { $_.CommandLine -like '*--expose-internals*' } | Select-Object -First 1
} while (-not $h -and (Get-Date) -lt $deadline)
"hostPid=$($h.ProcessId) started=$($h.CreationDate)"
```

注意：
- GUI 端口随机（历史：12764 → 6958 → 3719 → 11383 → 6426），**不要写死**；每次从宿主的监听端口重新识别。
- 首次启动到 GUI 可用大约 10–20 秒（本会话 13:16:49 启动器、13:16:50 宿主、13:17:22 broker）。

### 2.4 关闭

```powershell
# 关启动器即可带走整棵进程树
$launcher = Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" |
  Where-Object { $_.CommandLine -notlike '*--expose-internals*' -and $_.CommandLine -notlike '*--type=*' } |
  Sort-Object CreationDate | Select-Object -First 1
Stop-Process -Id $launcher.ProcessId -Force
Start-Sleep -Seconds 2
(Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" | Measure-Object).Count   # 期望 0
```

要点：
- 宿主、Electron 子进程、arbiter broker、helper 都是启动器后代，随树退出。
- **不要**把删 `C:\Users\freezingcold\.evolution-computer-use\arbiter\*.marker` 当作常规关闭步骤。F19 已实现自动接管：新 broker 发现旧 marker 属主 pid 已死（ESRCH）、标记年龄 ≥10s、管道严格相等且二次比对 id/at/pid 一致时，把旧标记改名 `*.stale-<at>-<8hex>` 并重新授予。
- 唯一需要手工处理的例外：broker 已被 **fenced**（进程内存永久拒绝，无法自愈）。表现为每笔输入都立刻报 `reason=marker-create-failed` 且 `phase=refused-before-start`。此时确认该 broker 进程（父=宿主、命令行含 `net.createServer`/`EVOLUTION_CU_BROKER_PIPE`）并停掉它，由下一代接管。

### 2.5 改代码后的重启规则（重要）

`npm run build` 会先 `rmSync(lib)` 再 `tsc` 输出到 `lib`；DSH 宿主在**启动时**加载 `lib`，因此：

- 构建后必须**完整退出 DSH 再重开**，刷新浏览器页面无效。
- 验证新代码已加载：宿主 `CreationDate` 晚于 `lib` 下对应 `.js` 的 `LastWriteTime`。
- `lib` 是 `gitignored` 且可再生的普通目录，不是软链。

---

## 3. 下一步：A16 真机验收（唯一未完成的验收项）

### 3.1 前置

- 宿主已加载 size-proof 构建（当前满足）。
- 测试页与采样器都在 `artifacts/cyble-validation-20261201/a16/`。

### 3.2 步骤

1）起测试页静态服务（**它是 DSH 子进程，DSH 重启后会消失，需要重起**）：

```powershell
& 'D:\Program Files\nodejs\node.exe' `
  'D:/evolution-computer-use/artifacts/cyble-validation-20261201/a16/static-server.mjs' `
  'D:/evolution-computer-use/artifacts/cyble-validation-20261201/a16' 47821
# 期望输出 A16_STATIC_READY http://127.0.0.1:47821/click-target.html
```

验证：`Invoke-WebRequest http://127.0.0.1:47821/click-target.html` → 200，LEN≈766。

2）开启多鼠标：`multi_mouse({enabled:true, task:"验证网页操作驱动多指针与审计"})`

3）起采样器（后台 job，600 秒）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File `
  "D:/evolution-computer-use/artifacts/cyble-validation-20261201/a16/a16-probe.ps1" `
  -Out "D:/evolution-computer-use/artifacts/cyble-validation-20261201/a16/a16-history-3.jsonl" -Seconds 600
```

采样器每 80ms 读最新 `pointer-state-*.json` 与 `companion-live.json`，内容变化才写一行。

4）派一个真实子 Agent，**工具加载顺序不能错**：

| 步 | 动作 |
| --- | --- |
| a | `deep_ptc_tools load desktop_mode` → `desktop_mode({mode:"background"})` |
| b | `deep_ptc_tools load page_open/page_read/page_click/page_shot` |
| c | `page_open({url:"http://127.0.0.1:47821/click-target.html"})` |
| d | `page_read()` 取按钮 ref（应为 1） |
| e | `page_click({ref:1})` |
| f | `page_read()` 确认 `#log` 变为 `CLICKED <ISO 时间>` |

5）**通过判据（三条全要）**：

- `pointer-state-*.json` 出现该 Agent 的指针行：`cursorAnchor:"spawn"`、真实物理 `x/y`（非空、非 0）、`motionMs≈1091`；
- `companion-live.json` 的 `rows` 出现该 Agent 行（`label` 有值、`action=click`、物理 `x/y`）；
- 页面 `#log` 确实变成 `CLICKED …`（证明真实点击生效，不是空转）。

6）收尾：停静态服务 job；`multi_mouse({enabled:false})`；关闭本轮新开的专用浏览器窗口；写 `artifacts/cyble-validation-20261201/a16/lead-report.md`；把 A16 标 done，并按结果更新 Q5。

### 3.3 历史失败记录（避免重踩）

- 2026-12-01 那轮：`page_open` 成功、`page_click` 生效（#log=CLICKED），但 `pointer-state` 始终空、companion 行只有 label 无 action/x-y。根因是 `readViewportWitness` 为占位实现、无条件返回 `ok:false`，几何给不出屏幕位置 → 只记审计、不派指针。已由提交 `856d01e` 修复。
- `page_open` 只接受 http/https；`file://` 报「只能打开 http 或 https 地址」。
- 专用浏览器窗口必须**可见**（非最小化），否则 content / witness 读不到 → 退化为无位置。
- 几何是**尺寸推定**：要求恰好一个可见 render widget、无 pinch、单显示器 DPI；不满足返回 null（不猜位置），边界已写进 F23。

---

## 4. 之后剩余的需求

### Q3 —— 严格 60fps 真实像素核验

当前	extbf{无法}录到覆盖层像素，原因链已查清：

- 渲染器只在 `DSH_MULTI_POINTER_CAPTURE=1` 时取消 `WDA_EXCLUDEFROMCAPTURE`（`scripts/windows-takeover.cs:3622`）。
- 逐帧轨迹只在 `DSH_MULTI_POINTER_FRAME_TRACE=<path>` 时输出（`:3620`，`TraceFrame` 在 `:4045-4061`，字段仅 `seq/tMs/wallMs/active/visuals[{id,x,y}]`，不含朝向/透明度）。
- 但入口 `probes/desktop-multi-pointer/index.mjs` 的 `startHelper()`（约 `:383-404`）spawn 时只传 `-StatePath` / `-LogPath`，**不透传这两个环境变量**。

**下一步要改的点**：让入口把 `DSH_MULTI_POINTER_CAPTURE` / `DSH_MULTI_POINTER_FRAME_TRACE` 透传给 helper（或加 config 注入），然后用真实子 Agent 操控 + 录屏逐帧比对。

### Q4 —— 十个真实子 Agent

十个真实子 Agent 各自通过操作工具驱动虚拟指针移动并排成一列，必须保留「操作调用 + 应用响应 + 指针/审计关联」证据；代码生成轨迹不算。

### Q5 —— 网页物理指针

与 A16 同一件事，A16 通过即基本满足；注意「未知物理坐标仅记审计，不算通过」。

---

## 5. 安全红线（不可越）

- root 只做架构、文档、整合与独立测试；**不写实现**，实现全部交子 Agent（`input-architect` / `gateway-architect`）。
- 不清默认 arbiter marker、不 reset、不杀未知 broker（除已确认 fenced 的那一个）。
- 不改主 DSH profile、官方安装路径、生产路由。
- 只推 fork：`thefreedoomdoor/evolution-computer-use-win`；不推 origin、不 force、不 npm 发布。
- 本轮真机验收用当前 DSH profile（C17）；DSH 界面由用户手动操作，只读截图（C18）。
- 测试结束只清理本轮新开窗口，不关用户同名窗口；遇未保存内容或归属不明先停下询问（Q6）。

---

## 6. 已知坑与处置

| 现象 | 原因 / 处置 |
| --- | --- |
| `输入仲裁服务断开了，这一步的结果不明。（source=poison; phase=refused-before-start; origin=broker-lost/waiting-grant/marker-create-failed; reason=marker-create-failed）` | broker 写 marker 失败并**进程级永久 fenced**。停掉该 broker（父=宿主、命令行含 `net.createServer`），让新 broker 接管；不要删 marker |
| 子会话 `load desktop` 返回 `loaded:[], unavailable:["desktop"]` | 工具表在切 background 之前已冻结。顺序必须是 `load desktop_mode` → `desktop_mode({mode:"background"})` → 下一 step 再 `load desktop` |
| `x、y 要在截图里面（1280×748）` | 坐标必须落在绑定窗口客户区内；不要给超出宽高的坐标 |
| 记事本 `desktop close` 报「它还开着，可能不接受关闭请求」 | 改点标题栏关闭按钮 → 保存对话框「不保存」 |
| `window <hwnd> is gone` | 点击已生效、窗口在两次调用之间关闭，是成功信号 |
| `tools.working_directory()` 报 `binding arguments must be lossless JSON` | 必须传参：`working_directory({})` |
| pwsh 的 workdir 变成 `D:/repo/repo` | 手写 Windows 反斜杠字面串丢分隔符；必须用 `working_directory({}).cwd` 的原值 |
| 日志读出乱码 | PowerShell 5.1 重定向是 UTF-16LE；用 `2>&1 \| Out-File -Encoding utf8`，或先转 UTF-8 |
| `git push` 返回 `HTTP 400` | 临时性；`$env:GIT_TERMINAL_PROMPT='0'` 后重试一次即可 |
| run_code 报 `execution timed out` | 有 120s 上限；长等待用后台 job 或短 `wait_agent` |
| 普通截图看不到虚拟指针 | 覆盖层默认 `WDA_EXCLUDEFROMCAPTURE`；证据用 `pointer-state` + `companion-live`，或设 `DSH_MULTI_POINTER_CAPTURE=1` |
| PowerShell 不支持 heredoc | commit message 先写文件，再 `git commit -F` |

---

## 7. 关键文件索引

**生产**

- `src/browser/cdp.ts` —— `readViewportWitness` / `WITNESS_EXPRESSION` / `readWitnessValue`（A16 修复）
- `src/browser/geometry.ts` —— `createGeometryResolver` 的 `measure` / `measureScale` / `viewportCss`
- `src/browser/page.ts` —— 每个动作的 `mark(phase)` / `place(layout)` / `at(css)`
- `src/desktop/arbiter.ts` —— FIFO / poison / marker / 错误诊断
- `src/desktop/pointerState.ts` —— writer、motionMs、release / merge
- `src/desktop/win32.ps1` —— helper：content / browserProfile / type / click / drag
- `scripts/windows-takeover.cs` —— 覆盖层绘制、补间、`TraceFrame`、capture 开关
- `probes/desktop-multi-pointer/index.mjs` —— 多指针插件入口

**测试**

- `tests/browserGeometry.test.ts`、`tests/browserGeometryIntegration.test.ts`
- `tests/desktopBackgroundType.test.ts` + `tests/fixtures/desktop-background-type.ps1`
- `tests/desktopArbiterBroker.test.ts`、`tests/desktopArbiterShutdown.test.ts`
- `tests/nativeTools.test.ts`、`tests/activityMultiThought.test.mjs`

**文档与证据**

- `docs/design/cyble-multi-mouse-implementation-plan.md`（§61 = A16 size-proof）
- `PROJECT-CARDS.md`（F1–F23 / Q1–Q9 / R1–R16）
- `artifacts/cyble-validation-20261201/a16/` —— 测试页、静态服务、采样器、生产/测试契约、日志
- `artifacts/cyble-validation-20261201/a8b/lead-report.md` —— A8
- `artifacts/cyble-validation-20261201/q789/lead-report.md` —— Q7/Q8/Q9
- `artifacts/cyble-validation-20261201/a11a13/lead-report.md` —— A7/A11/A12/A13

---

## 8. 常用命令

```powershell
cd D:/evolution-computer-use
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
git status --short
$env:GIT_TERMINAL_PROMPT='0'; git push fork HEAD:refs/heads/cyble
git ls-remote fork refs/heads/cyble
```

门禁基线（HEAD 856d01e）：typecheck exit 0；全量 `886 tests / 884 pass / 0 fail / 2 skipped`，约 53–63s。

---

## 9. 交接时的实况快照（2026-12-02 13:23）

- 宿主 PID 5192（13:16:50 起），launcher 6140（13:16:49），arbiter broker 15188（13:17:22）。
- GUI `http://127.0.0.1:6426`（`GET /` 401）；预览代理 47477（`/p/…` 200）。
- 静态测试服务**已停**（47821 无响应，上次 DSH 重启带走了旧进程）。
- `git status`：`M docs/design/cyble-multi-mouse-implementation-plan.md`，`?? PROJECT-CARDS.md`，`?? docs/design/acceptance/`。
- 本轮新增门禁日志：`artifacts/cyble-validation-20261201/a16/handoff-typecheck.log`、`handoff-full.tap`。
- 未做：A16 真机复测、Q3/Q4/Q5；未清 marker、未 reset、未杀 broker。
