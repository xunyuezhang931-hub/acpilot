# ACPilot 安装说明（用户版）

## 准备

- macOS / Linux，Node.js 20+
- Google Chrome 或其他 Chromium 浏览器（豆包浏览器为实验性支持）
- 已安装并登录豆包 CLI（或其他兼容 ACP 的 Agent）

确认 CLI 可用：

```bash
doubao --version
# 如果提示找不到命令，使用实际路径，例如：
# ~/.dsh/bin/doubao-cli --version
```

## 1. 安装依赖并构建

```bash
cd acpilot
npm run setup
npm run build
```

构建产物在 `extension/.output/chrome-mv3/`。

## 2. 启动本地桥

```bash
ACPILOT_CLI="$HOME/.dsh/bin/doubao-cli" npm run bridge
```

启动后终端会打印：

- `pair token: ...`（配对令牌，也保存在 `~/.acpilot/token`）
- `bridge listening on ws://127.0.0.1:47810`

保持这个终端窗口运行。

## 3. 加载扩展到 Chrome

1. 打开 `chrome://extensions`
2. 打开右上角「开发者模式」
3. 点击「加载已解压的扩展程序」
4. 选择 `acpilot/extension/.output/chrome-mv3/`
5. 点击工具栏里的 ACPilot 图标打开侧边栏

首次打开会显示配对页，把 `~/.acpilot/token` 里的令牌粘进去并连接。

## 4. 在豆包浏览器中使用（实验性）

1. 打开豆包浏览器地址栏，输入 `chrome://extensions`；如果无法打开，尝试菜单 → 扩展程序。
2. 开启开发者模式，加载未打包的扩展，选择同一个 `extension/.output/chrome-mv3/`。
3. 若浏览器支持侧边栏接口，点击工具栏 ACPilot 图标即可打开；若不支持，请反馈，需要改用弹窗窗口版本。

## 常见问题

- **一直显示未连接**：确认本地桥还在运行，且 `ws://127.0.0.1:47810` 没有被其他程序占用。
- **Claude 相关界面**：ACPilot 是独立实现，不依赖 Claude 扩展，也不需要 Claude 账号。
- **切换权限模式**：侧边栏底部左侧按钮（默认「全部允许」）可切换为「总是询问 / 风险时询问 / 仅规划」。
- **模型或推理强度选不了**：需要在一个对话里先发送第一条消息，ACP 返回配置选项后才能切换。
