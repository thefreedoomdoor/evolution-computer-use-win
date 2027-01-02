# Evolution Computer Use Bridge（MV3 轻量扩展）

用于将日常 Edge / Chrome 中**由你显式点选授权的单个标签页**安全桥接到 `evolution-computer-use-win`（默认关闭、默认只读、30 分钟到期自动收回）。

## 离线加载步骤

1. 在 DSH 设置页「日常浏览器桥接」卡片开启开关，复制**监听端口**与**一次性配对码**。
2. 打开 Edge `edge://extensions` 或 Chrome `chrome://extensions`，开启「开发者模式」。
3. 点击「加载解压缩的扩展」，选择仓库下的 `bridge-ext/` 目录。
4. 点击工具栏中的 **ECU 浏览器桥接** 图标，填入端口和配对码完成配对，再为当前标签页选择「仅只读」或「允许读写」。

## 安全边界

- **仅回环通信**：仅连接 `ws://127.0.0.1:<port>/bridge`，配对码仅保存在 `chrome.storage.session`。
- **禁止无痕窗口**：`manifest.json` 声明 `"incognito": "not_allowed"`。
- **调试条取消即锁定**：点击浏览器顶部“取消调试”后立即进入锁定状态，必须手动重新授权。
- **敏感控件盲接管**：命中密码框、验证码/OTP、支付确认控件时拒绝派发并开启隐私幕布（停止截图与 DOM 读取）。
