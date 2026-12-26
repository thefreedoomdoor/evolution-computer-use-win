# 浅色（白天）主题设置页选中态黑底黑字修复 — 2026-12-23

- 分支：`feat/session-container`（工作区改动未提交，HEAD `9f1d16b`）。
- 任务卡：v45 的 G4/A4，用户原话（m20570）：「小修复，在白天UI下，切换按钮等UI也有问题」。
- 范围：只改设置页选中态文字颜色常量与对应回归测试；不改设置页布局、交互和其它主题变量。

## 1. 根因

- `plugin/lib/client.js:66` 原先把选中态文字颜色写成 `const onBrandText = 'var(--dsw-alias-brand-foreground, #0b0d10)'`，而所有选中态背景都是 `var(--dsw-alias-brand-primary, #5b8def)`（预设按钮、模式分段、外观页签、模式/感知选项共 5 处）。
- 深色主题下 `brand-primary` 是近白色、文字用深色可读；浅色（白天）主题下 `brand-primary` 变成近黑色，`brand-foreground` 在该主题下同样为深色（或未定义时回退 `#0b0d10`），于是选中按钮和页签渲染成黑底黑字、文字不可见，与用户截图一致。

## 2. 修改内容

| 文件 | 修改 |
| --- | --- |
| `plugin/lib/client.js` | `onBrandText` 改为 `var(--dsw-alias-bg-base, #ffffff)`：选中态文字取页面底色变量。浅色主题得到白字压近黑底，深色主题得到深字压近白底，两种主题自动保持对比；注释同步说明不能依赖 `brand-foreground`。 |
| `tests/pluginClientPreview.test.ts` | 新增静态回归测试「设置页选中态文字取页面底色，浅色主题下不会黑底黑字」：断言常量精确等于 `var(--dsw-alias-bg-base, #ffffff)`、不再出现 `var(--dsw-alias-brand-foreground`、5 处使用都作为 `color:`。 |
| `README.md`、`README.en.md`、`AGENTS.md` | 全量测试计数更新为 935 tests / 933 pass / 0 fail / 2 skipped。 |

## 3. 验证

证据目录：`docs/design/acceptance/evidence/light-theme-selected-contrast-2026-12-23/`。

- `node --check plugin/lib/client.js`：`NODE_CHECK_EXIT=0`（`node-check.log`）。
- `npm run typecheck`（`tsc --noEmit`）：`TSC_EXIT=0`（`typecheck.log`）。
- 相关专项 `tests/pluginClientPreview.test.ts` + `tests/plugin.test.ts`：30 tests / 30 pass / 0 fail / 0 skipped，`NODE_TEST_EXIT=0`（`targeted-tests.log`）。
- 全量：935 tests / 933 pass / 0 fail / 2 skipped / 49209ms，`NODE_TEST_EXIT=0`（`full-tests.log`）；相对 934/932 基线新增 1 条测试。
- `git diff --check` 无输出：`GIT_DIFF_CHECK_EXIT=0`（`git-diff-check.log`）。

## 4. 生效方式与限制

- `plugin/lib/client.js` 是直接加载的纯 JS，无构建步骤；按长期约定本次未执行 `npm run build`、未重启 DSH。用户在 DSH 刷新插件设置页（缓存顽固时完整重开 DSH）即可看到选中态白字对比效果。
- 深浅主题的视觉效果由主题变量推导并加了静态回归测试，未在本次会话内截取真实浅色主题 GUI 截图。
