# 设置页下拉选项对比度修复验收（2026-12-18）

## 问题

DSH 设置页插件 `evolution-computer-use-win` 的「子会话环境与预览」中，预览帧率展开后出现白底白字，只有高亮项可见；按应用策略、操作横幅位置等共用 `SelectField` 的下拉也存在同一风险。

## 根因

`plugin/lib/client.js` 的 `boxStyle` 给 `<select>` 设置了 `background: transparent` 与 `color: inherit`，但两处 `<option>` 都没有任何显式样式。浏览器原生弹层在部分环境下回退为白色背景，而选项文字继承了浅色主题的 `#f9fafb`，于是白底白字；仅高亮项因自带系统高亮底色而可见。

## 修复

- `plugin/lib/client.js` 新增 `selectOptionStyle`：`backgroundColor: 'var(--dsw-alias-bg-layer-2, #2c2c2e)'`、`color: 'var(--dsw-alias-label-primary, #f9fafb)'`。变量随 DSH 明暗主题变化，回退值取暗色主题实测值。
- 预览帧率下拉的四个 `<option>` 与共享 `SelectField` 的 `<option>` 都使用该样式；全文件只有这两处 `<select>`。
- 导出 `SelectField` 供单元测试直接渲染共享下拉。

## 验证

- `node --check plugin/lib/client.js`：退出码 0。
- `node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/pluginClientPreview.test.ts`：7 tests / 7 pass / 0 fail。新增用例同时断言预览帧率的 4 个选项和共享 `SelectField` 的选项都带主题背景与文字色。
- `npm run typecheck`：退出码 0。
- `npm test`：741 tests / 739 pass / 0 fail / 2 skipped，退出码 0。
- `git diff --check`：无输出，退出码 0。

### 真实设置页验证

使用隔离的影子 DSH 实例（virtual-harness `ui-check`，独立临时 profile 与数据，不触碰用户真实数据/桌面输入），在 Chrome 159 中通过 CDP 真实鼠标点击展开下拉并截图：

- 预览帧率下拉：4 个选项的 `backgroundColor` 计算值为 `rgb(44, 44, 46)`，`color` 为 `rgb(249, 250, 251)`，`color-scheme: dark`；展开截图中 0/30/60/120 fps 与高亮项均清晰可读。
- 共享 `SelectField`（操作横幅位置的 4 项下拉）：同样的计算值与内联样式，展开截图清晰可读。

![预览帧率下拉展开](evidence/session-container/ui-dropdown-fps-open-2026-12-18.png)

![共享下拉展开](evidence/session-container/ui-dropdown-shared-open-2026-12-18.png)

## 边界

- 修复仅涉及下拉选项对比度样式与相关测试，未改动帧率/预览/按应用策略行为；未手改 `lib/`，未 commit/push。
- 未在用户正在使用的 DSH 窗口里点击；真实验证在隔离影子 DSH 的 Chromium 页面完成。