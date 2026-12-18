# AI Agent 接入指南

这份指南面向首次接入 Agent Browser Bridge 的用户与 AI Agent。

它不是独立浏览器，也不是安全沙箱，而是让本地 Agent 通过浏览器扩展操作用户日常浏览器的底层桥：

- **Chrome（默认，推荐）**：监听 `127.0.0.1:8778`，保留用户日常登录态与真实浏览器指纹。
- **Firefox（可选）**：监听 `127.0.0.1:8779`（设 `BRIDGE_BROWSER=firefox`），必须以 Remote Agent 模式启动，期间 `navigator.webdriver === true` 且地址栏显示机器人图标，风控站点请只用 Chrome，详见 [firefox/SKILL.md](../skills/agent-browser-bridge/firefox/SKILL.md)。

## 四个组件

```text
浏览器扩展 (MV3)  <->  relay 本地桥 (127.0.0.1:8778)  <->  AI Agent (MCP / CLI / JS SDK / HTTP)
```

- **浏览器扩展**：加载在用户日常 Chrome（或 Firefox）中，按需注入顶层内容脚本读取并操作网页（未接管的标签页与 iframe 零注入）。
- **relay**：本地 Node.js 服务，默认由 Chrome Native Messaging 按需拉起，维护连接、并发队列与最近错误缓冲。
- **客户端入口**：
  - `mcp/server.mjs`：MCP stdio Server（暴露 `browser_read` / `browser_open` / `browser_snapshot` / `browser_click` / `browser_type` / `browser_batch` / `browser_rpc` 等工具，持久化 WebSocket 通道）。
  - `skills/agent-browser-bridge/scripts/bb.mjs`：Skill 自包含命令行入口（token 自动读取）。
  - `skills/agent-browser-bridge/scripts/lib/bridge.mjs`：零外部依赖 JS 库（HTTP Keep-Alive / WS 持久连接、返回解包、Tab 租约、异常自动清理）。
  - `agent/cli.mjs`：仓库开发命令（`reload-ext` / `verify` / `cursor` / `listen`）。
- **Skill**：[skills/agent-browser-bridge/SKILL.md](../skills/agent-browser-bridge/SKILL.md) 及其子技能。

## 首次接入流程（5 步）

AI Agent 首次接入时按顺序确认并执行，每步向用户汇报结果：

1. **确认前置条件**：macOS、已安装 Google Chrome、Node.js >= 18（`node --version`）、用户知晓桥会访问当前浏览器真实登录态。
2. **注册 Native Host 并软链 Skill**：
   ```bash
   bash /path/to/chrome-agent-bridge/relay/install-host.sh
   mkdir -p ~/.agents/skills
   ln -sfn /path/to/chrome-agent-bridge/skills/agent-browser-bridge ~/.agents/skills/agent-browser-bridge
   ```
   - 不传参时 `install-host.sh` 根据 `extension/` 路径自动计算扩展 ID；使用其他 Skill 目录（如 `~/.claude/skills`）可同步建软链。
   - 本地 Bearer Token 保存在 `~/.chrome-agent-bridge/token`（`0600`），严禁泄漏或提交到 Git。
3. **加载扩展并重启 Chrome**：打开 `chrome://extensions`，开启「开发者模式」，「加载已解压的扩展程序」选择 `extension/`，然后按 `⌘Q` 完全退出并重开 Chrome（Native 模式下 Chrome 会按需拉起 host）。
4. **验证连接**：
   ```bash
   curl -s http://127.0.0.1:8778/status   # 预期含 "ok":true,"extConnected":true
   cd /path/to/chrome-agent-bridge
   node agent/cli.mjs verify              # 全项自检通过才算完成
   ```
5. **可选：接入 MCP**：
   ```bash
   cd /path/to/chrome-agent-bridge/mcp && npm install
   claude mcp add agent-browser-bridge -- node /path/to/chrome-agent-bridge/mcp/server.mjs
   ```

## AI Agent 日常调用与接入规范

### 推荐调用方式

- **MCP 会话**：直接调用 `browser_read`（纯文本读取可传 `blockResources: ["image","media","font"]` 加速）、`browser_open`、`browser_snapshot`、`browser_click`、`browser_type`、`browser_batch`（同 tab 多步单往返）、`browser_rpc`。
- **CLI 与脚本**：单步探查用 `node skills/agent-browser-bridge/scripts/bb.mjs`；多步/批量脚本使用 `skills/agent-browser-bridge/scripts/lib/bridge.mjs`（长驻脚本推荐 `transport: "ws"`）：

```js
import { Rpc } from "./skills/agent-browser-bridge/scripts/lib/bridge.mjs";

const rpc = new Rpc({ agentId: "agent-a", agentName: "MyTask", transport: "ws" });
await rpc.preflight();

// 1. 直接读网页（自动打开/复用后台 tab、处理后台未渲染、读完关闭临时 tab）
const doc = await rpc.readPage("https://example.com", { blockResources: ["image", "media", "font"] });

// 2. 多步交互：安全选 tab + 自动清理临时 tab
await rpc.withPage("https://example.com", async (tabId) => {
  await rpc.claimTab(tabId, 120000); // 多 Agent 并行时可申请互斥租约，退出自动释放
  const snap = await rpc.snapshotCompact(tabId);
  await rpc.batch(tabId, [
    { method: "page.typeReal", params: { selector: "@e1", text: "hello" } },
    { method: "page.clickReal", params: { selector: "@e2" } },
  ]);
  await rpc.releaseTab(tabId);
});

await rpc.cleanup();
```

### 日常操作纪律

1. **读网页直接用 `page.read` / `browser_read`**（无需先手工调 `status` → `tabs` → `snapshot`），禁止先用 `curl` / `WebFetch` 试探网页。
2. **导航必须用 `page.navigate` 或 `tabs.resolve`**，禁止在 `page.evaluate` 中直接改 `location.href`。
3. **等待使用条件等待**（`page.waitForReady` / `page.waitForUrl` / `page.waitForSelector`），不用固定 sleep。
4. **多 Agent 并行互斥**：通过 `rpc.claimTab(tabId)` / `tabs.claim` 申请租约（默认 120s、最长 1h），用完释放；被占用时返回 `TAB_LEASED`。
5. **不可逆与外发动作前先确认**：发消息、投递、下单、删除或提交表单前必须获得用户确认，变更后回读验证。

## 并发、取消语义与错误码

- **同 tab 串行，跨 tab 并行**：同一 tab 的普通操作在 host 严格串行；控制与释放命令（`tabs.close` / `tabs.get` / `session.detach` / `page.restoreActive`）绕过排队直通，且 `tabs.close` 会取消同 tab 排队中的请求。
- **单请求取消语义**：单个 HTTP 请求断开时，host 仅精确取消该请求（不影响同一 `agentId` 的其它并发请求）；若已派发给扩展，在扩展支持 `rpc.cancel` 时通知中止在途等待（如 `waitForLoad` / `waitForReady` / `waitForUrl`）。
- **超时与预算**：`timeoutMs` 覆盖排队 + 等重连 + 执行全程，超时后 `error.details.phase` 标明阶段（`queued` / `waiting-ext` / `executing`）。结构化细节统一从 `e.details` / `e.detail(key)` 读取。

常见错误码与处置（完整清单见 [KNOWN_ISSUES.md](../skills/agent-browser-bridge/KNOWN_ISSUES.md)）：

- `AGENT_STOPPED`：用户在页面点击「停止 Agent」，立即停止一切写操作并汇报进度，不得自动 `agent.resume`。
- `STALE_ELEMENT_REF`：快照 `@eN` 节点已被移除，重新调 `page.snapshot` 获取新引用。
- `ERROR_PAGE`：目标页为浏览器错误页（网络 / DNS / 证书异常），检查 URL 与网络，不要原地重试。
- `PAGE_CONTEXT_TIMEOUT`：页面上下文失效（后台冻结会自动 CDP 解冻重试一次；仍失败调 `tabs.prepare` 或 `tabs.reload`）。
- `TAB_HIDDEN`：**仅 Chrome**，后台标签页不处理 CDP 鼠标/按键事件，先 `page.ensureActive`（`rpc.clickReal` / `rpc.typeReal` 与 MCP 工具已自动重试）。
- `TAB_LEASED`：Tab 已被其他 Agent 租用，换标签页或等待释放。
- `EXT_DISCONNECTED` / `CONNECTION_REFUSED`：扩展断开或本地桥未启动。

## 常见故障排查

- **`CONNECTION_REFUSED` / `ECONNREFUSED`**：Chrome 未运行，或 Native Host 未注册/启动脚本找不到 `node`。运行 `node skills/agent-browser-bridge/scripts/preflight.mjs` 查看注册表、进程数与 `host.log` 诊断。
- **`extConnected: false`**：确认扩展已启用、`~/.chrome-agent-bridge/token` 权限与配置正常，注册 Native Host 后使用 `⌘Q` 完全重启 Chrome（若确需独立 WS 模式可进 `relay/` 运行 `npm start`）。
- **`401 UNAUTHORIZED`**：Token 不匹配，从 `~/.chrome-agent-bridge/token` 读取并设为 `BRIDGE_TOKEN`（项目不提供免鉴权 `/token` 接口）。
- **无法注入页面**：检查是否命中受保护协议（`UNSUPPORTED_URL`，如 `chrome://`）或浏览器错误页（`ERROR_PAGE`）；普通网页先调 `tabs.prepare` 重新注入。
- **更多参考**：完整行为红线、站点子技能与 RPC 详单见 [SKILL.md](../skills/agent-browser-bridge/SKILL.md)、[reference/core.md](../skills/agent-browser-bridge/reference/core.md) 与 [reference/rpc.md](../skills/agent-browser-bridge/reference/rpc.md)。

## 权限和安全边界

- Agent 可读取当前浏览器已登录网页可见内容，并在页面执行 JS；Token 为本机控制凭证，不得泄漏。
- 该项目不是安全沙箱；对外发送、提交、下单、删除等不可逆操作前必须先经用户确认。
- 详细说明见 [SECURITY.md](../SECURITY.md)。
