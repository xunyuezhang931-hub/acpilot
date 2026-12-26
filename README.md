# ACPilot

> 把兼容 ACP 的 Agent 接进你的浏览器侧边栏：读标签页、读页面、点击、输入、导航、截图，还能多标签并行对话。默认「全部允许」，需要时再切回询问模式。

ACPilot 是一个 **Chromium 侧边栏扩展 + 本地 Node 桥**。桥通过 [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) 启动本机已登录的 Agent（默认 `doubao acp serve`，任何兼容 ACP 的 Agent 都可以替换），再通过 ACP 的 `mcpServers` 把一组浏览器工具注入给 Agent。Agent 决定是否调用工具，扩展在你的真实浏览器配置里执行，登录态、Cookie、扩展全都沿用。

> **非官方项目**，与字节跳动、Anthropic 均无关联。项目本身不打包任何 Agent CLI，`Doubao CLI` 仅用于说明兼容性。界面与图标为独立设计，未复用 Claude for Chrome 的代码或素材。

## 特性

- **真实浏览器**：在用户当前 Chrome（以及支持侧边栏的 Chromium 浏览器）里执行，复用登录态；不需要另起自动化浏览器，也不需要导出 Cookie。
- **侧边栏 Agent 对话**：流式回复、思考过程折叠、工具调用卡片（执行中 / 完成 / 失败，可展开参数和结果）、计划卡片。
- **多标签并行会话**：侧边栏内可以同时开多个对话，每个对话独立会话、模型、推理强度和权限模式；切换浏览器标签页时当前对话会跟随页面上下文。
- **历史对话抽屉**：支持本机 ACP 会话回放、重命名、删除，以及查看豆包 App 侧历史记录（只读全文）。
- **权限模式**：
  - `全部允许`（默认，`bypass_permissions`）：浏览器工具直接执行，不再逐步弹确认。
  - `总是询问`（`default`）：每个浏览器工具都确认。
  - `风险时询问`（`auto`）：只对 `acpilot_browser_click` / `acpilot_browser_type` 等会改变页面的操作确认。
  - `仅规划`（`plan`）：禁止修改页面，只允许读取和规划。
  - 确认卡片支持「拒绝 / 允许一次 / 始终允许」，选「始终允许」后切到全部允许。
- **模型与推理强度**：发送第一条消息后，可在底部菜单切换 ACP Agent 暴露的模型与推理强度（低 / 中 / 高 / 超高 / 最大）。
- **本地优先**：桥只监听 `127.0.0.1:47810`，要求配对令牌；令牌保存在 `~/.acpilot/token`（0600）和浏览器本地存储里。
- **无品牌依赖**：项目名、界面、配色与图标均为自有/开放素材，产品名为 ACPilot；不包含豆包官方 App 图标或官方 UI 素材。

## 架构

```text
Chromium side panel (React, WXT)
        │  WebSocket ws://127.0.0.1:47810 (pairing token)
        ▼
acpilot bridge (Node ESM)
        │  ACP v1 over stdio (`doubao acp serve`)
        ▼
ACP Agent ── MCP stdio helper ──unix socket──▶ bridge ──▶ side panel ──▶ chrome.scripting / chrome.tabs
```

1. 扩展通过 WebSocket 连到本地桥并发送配对令牌。
2. 桥懒启动 ACP Agent（`initialize`），一个 ACP 进程内可挂多个 `session/new` / `session/load` 会话。
3. 每个会话在 `mcpServers` 里注入同一个 stdio MCP server，但带不同的 `ACPILOT_TAB_ID`，工具调用、权限确认和流式输出都会路由回对应的侧边栏对话。
4. Agent 调 `tools/list` / `tools/call` 时，MCP helper 通过 unix socket 询问桥；桥把工具调用转成 WebSocket 消息发给扩展执行。
5. 关闭侧边栏标签时会话会被暂存，重新打开历史对话可立即恢复回放，不触发 ACP `session busy`。

### 浏览器工具

| 工具 | 作用 | 权限 |
| --- | --- | --- |
| `acpilot_browser_tabs` | 列出当前窗口标签页（id、标题、URL、是否激活） | 只读 |
| `acpilot_browser_snapshot` | 读取当前页面：标题、URL、正文摘录、可见可交互元素 `[e1]…` | 只读 |
| `acpilot_browser_navigate` | 让标签页跳转到 http(s) URL | 只读 |
| `acpilot_browser_click` | 点击快照中的元素 `eN` | 会改页面 |
| `acpilot_browser_type` | 在输入框/文本域/contenteditable 中填字，可选按 Enter 提交 | 会改页面 |
| `acpilot_browser_scroll` | 上/下滚动约一屏 | 只读 |
| `acpilot_browser_screenshot` | 截取标签页可见区域 PNG | 只读 |

## 快速开始

环境要求：macOS / Linux（Windows 的桥 IPC 已写但未验证）、Node.js 20+、Chrome 或其他 Chromium 浏览器，以及一个已登录的 ACP Agent CLI（默认 `doubao`）。

### 1. 安装依赖并启动本地桥

```bash
npm run setup
npm run bridge
```

首次启动会在 `~/.acpilot/token` 生成配对令牌并打印到终端。如果 `doubao` 不在 PATH 里，用 `ACPILOT_CLI` 指定绝对路径：

```bash
ACPILOT_CLI="$HOME/.dsh/bin/doubao-cli" npm run bridge
```

### 2. 构建并加载扩展

```bash
npm run build
```

打开 `chrome://extensions` → 开启右上角「开发者模式」→「加载已解压的扩展程序」→ 选择 `extension/.output/chrome-mv3/`。

### 3. 配对

点击工具栏的 ACPilot 图标打开侧边栏，把终端里的配对令牌粘贴进去并连接。看到顶部「ACPilot · 豆包 CLI」与「已连接」状态就可以让它干活了。

详细安装步骤见 [docs/INSTALL.md](docs/INSTALL.md)；想直接让 AI 帮你装，见 [docs/AI_INSTALL.md](docs/AI_INSTALL.md)。

## 在豆包浏览器中使用

豆包浏览器同样基于 Chromium。可以尝试：

1. 在地址栏打开 `chrome://extensions`（如果被拦截，打开菜单 → 扩展程序）。
2. 开启「开发者模式」→「加载已解压的扩展程序」→ 选择 `extension/.output/chrome-mv3/`。
3. 如果浏览器支持 `sidePanel` API，点击工具栏图标即可打开侧边栏；如果该浏览器不支持 `sidePanel`，则需要改用弹窗窗口方案（实验性，见 Roadmap）。

## 配置

通过环境变量传给桥：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ACPILOT_CLI` | `doubao` | ACP Agent 命令 |
| `ACPILOT_PORT` | `47810` | WebSocket 端口（只监听 127.0.0.1） |
| `ACPILOT_PERMISSION_MODE` | `bypass_permissions` | 传给 ACP Agent 的默认权限模式（`default` / `auto` / `plan` / `bypass_permissions`） |
| `ACPILOT_CWD` | 启动桥时的当前目录 | ACP 会话的工作目录，也会影响本机历史列表过滤 |
| `ACPILOT_HOME` | `~/.acpilot` | 令牌、状态目录 |
| `ACPILOT_TOKEN` | 自动生成 | 手动指定配对令牌 |
| `ACPILOT_DEBUG` | 关 | 打印桥、MCP IPC、Agent stderr 调试日志 |

## 安全模型

- **本地回环 + 令牌**：WebSocket 只绑定 `127.0.0.1`，未通过令牌校验的连接会立刻断开；令牌是 48 位随机 hex。
- **默认全部允许**：默认 `bypass_permissions`，浏览器工具不会逐步询问；这是为了日常使用流畅。也可以在底部权限菜单随时切到「总是询问 / 风险时询问 / 仅规划」。
- **确认逻辑在桥和扩展中**：切到询问模式后，需要确认的工具由桥在转发前拦截；Agent 无法仅凭提示词绕过。
- **限制**：当前版本不执行任意页面 JS（没有 `browser_evaluate`）；遇到登录、验证码请自己接管；涉及支付、删除等敏感动作请先切到询问或仅规划模式，或自行再确认。

## 开发

```bash
npm run typecheck      # 扩展 TypeScript 检查
npm run build          # 构建扩展到 extension/.output/chrome-mv3
npm run smoke -- "调用 acpilot_browser_tabs 看看我开着几个标签页"   # 需要先启动桥；用假扩展回包验证 ACP+MCP 链路
```

目录：

```text
bridge/     Node 桥：ACP 多会话客户端、stdio MCP helper、unix socket 工具桥、WebSocket 服务、历史导出
extension/  WXT + React 侧边栏扩展：UI、浏览器工具执行、设置/配对/历史
docs/       安装文档与截图
.github/    GitHub Actions：扩展类型检查与构建
```

## 已知限制 / Roadmap

- 快照和点击目前基于 `chrome.scripting` + DOM，暂不支持 Shadow DOM、跨域 iframe、canvas/图片坐标点击；后续可换到 `chrome.debugger`（CDP）提升覆盖率。
- 仅支持标签页的可见区域截图；暂不支持整页截图。
- 暂不支持文件上传、标签页分组；`browser_evaluate` 尚未实现。
- Windows 下 MCP 工具桥的命名管道路径已写但未验证。
- 豆包浏览器等非 Chrome Chromium 浏览器的 `sidePanel` 兼容性需要实测，必要时提供弹窗/独立窗口降级模式。
- 计划：站点级权限记忆、`browser_evaluate`（带确认）、整页截图、打包发布 / Release 压缩包。

## 致谢

- [Agent Client Protocol](https://agentclientprotocol.com/)
- 产品交互思路参考了 Claude for Chrome 与开源的 [Nanobrowser](https://github.com/nanobrowser/nanobrowser)；本项目为独立实现，未拷贝其代码或素材。
- 莫比乌斯环图标来自 [lobe-icons](https://github.com/lobehub/lobe-icons)（MIT）。

## License

[MIT](LICENSE)
