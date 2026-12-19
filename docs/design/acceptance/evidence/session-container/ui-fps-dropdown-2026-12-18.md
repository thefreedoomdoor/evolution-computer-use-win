# 帧率下拉选项可读性修复（2026-12-18）

## 问题

用户报告设置页 `evolution-computer-use-win` 的「预览帧率」下拉展开后白底白字，只有高亮项可见。根因是选项继承了浅色文字、背景透明，Electron 原生下拉弹层回退白底。

## 修复

- `plugin/lib/client.js`：新增共享 `selectOptionStyle`，显式使用 DSH 主题变量 `--dsw-alias-bg-layer-2`（兜底 `#2c2c2e`）作背景、`--dsw-alias-label-primary`（兜底 `#f9fafb`）作文字色。
- 同时应用到「预览帧率」`select` 选项和共享 `SelectField` 的选项（按应用、外观设置等同一页共用）。
- `tests/pluginClientPreview.test.ts`：新增用例断言两处下拉的全部 `<option>` 都带这两条精确样式。

## 验证

- `node --check plugin/lib/client.js`：exit 0。
- `node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/pluginClientPreview.test.ts`：7 tests / 7 pass / 0 fail。
- `npm run typecheck`：exit 0。
- `npm test`：741 tests / 739 pass / 0 fail / 2 skipped，exit 0。
- `git diff --check`：无输出。
- 隔离影子 DSH 设置页：页面计算样式为背景 `rgb(44, 44, 46)`、文字 `rgb(249, 250, 251)`；CDP 真实点击展开后四个选项（0（不预览）/ 30 fps / 60 fps / 120 fps）全部可读。截图：
  - [关闭态](ui-fps-dropdown-closed-2026-12-18.png)
  - [展开态](ui-fps-dropdown-open-2026-12-18.png)

## 说明

- 测试使用隔离的 virtual-harness 影子 DSH 实例与 headless Chrome，不动用户的真实配置或桌面输入。
- 未修改 `lib/`，未提交或推送。