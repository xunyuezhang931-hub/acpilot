# 给 AI 的 ACPilot 安装指引

> 把以下内容直接交给能操作本机终端的 AI 助手。目标：安装依赖、构建扩展、启动本地桥，并指导用户在浏览器中加载扩展。

## 执行步骤

1. 确认 Node.js 版本 ≥ 20：
   ```bash
   node --version
   ```
2. 确认豆包 CLI 可用（找不到 `doubao` 时尝试 `~/.dsh/bin/doubao-cli`）：
   ```bash
   command -v doubao || ls "$HOME/.dsh/bin/doubao-cli"
   ```
3. 在仓库根目录安装依赖并构建：
   ```bash
   npm run setup
   npm run build
   ```
   验证 `extension/.output/chrome-mv3/manifest.json` 存在，且 `version` 为 `0.2.0`。
4. 检查端口 47810 是否已被占用；如果桥没启动，在后台启动并确认日志出现 `bridge listening on ws://127.0.0.1:47810`：
   ```bash
   ACPILOT_CLI="$HOME/.dsh/bin/doubao-cli" npm run bridge
   ```
   不要把 `~/.acpilot/token` 的完整内容写进聊天记录或日志。
5. 告诉用户在 Chrome 打开 `chrome://extensions` → 开发者模式 → 加载已解压的扩展程序 → 选择 `extension/.output/chrome-mv3/`。
6. 用户打开侧边栏后输入配对令牌；可在终端读取令牌提示但不要公开完整值：
   ```bash
   wc -c < "$HOME/.acpilot/token"
   ```
7. 验收：连接后顶部应显示 `ACPilot` 与 `豆包 CLI`，底部权限按钮默认「全部允许」。新建对话发送“列出当前浏览器标签页”，应调用 `acpilot_browser_tabs` 并返回真实标签页。

## 注意

- 默认权限模式为 `bypass_permissions`（全部允许），不要擅自改回每步确认。
- 如用户要求加载到豆包浏览器：先检查 `chrome://extensions` 是否可访问；不支持 `sidePanel` 时停止并说明需要弹窗降级版本。
- 项目为非官方第三方连接器，不包含任何官方商标素材。
