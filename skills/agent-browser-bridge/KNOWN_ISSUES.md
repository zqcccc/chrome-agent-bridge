# Agent Browser Bridge —— Agent 行为约束与已知状态

> 本文件是给**所有使用本 skill 的 Agent** 的行为约束，不只是故障记录。
> 使用本桥操作任何网站前，先读本文件；违反约束会被视为执行错误。

## 约束零之前：变更类操作必须回读验证

**删除 / 保存 / 提交 / 发布之后，必须重新加载列表页或详情页，确认目标状态真的变了。**

- **不得以脚本自己打印的 `✓ 已删除` / `✓ 已保存` 作为成功依据。** 按钮被点到 ≠ 请求发出去了。
- 可用 `scripts/lib/bridge.mjs` 的 `rpc.mutateAndVerify(mutate, verify, {timeoutMs})` 强制这个模式：变更只执行一次，之后轮询回读直到确认或超时。
- **回读时不要只信「页面看起来对」**：子技能里有现成回读接口的先用（如 LinkedIn 的 `readSection()`），它们处理了该站的坑（懒渲染、SDUI 无 `<li>` 等）。

## 已知错误码速查（先分清「桥/扩展的锅」还是「页面的锅」）

排查前先看错误码，**不要凭 message 文本猜**：

| 错误码 | 真实含义 | 该怎么办 |
| --- | --- | --- |
| `AGENT_STOPPED` | **用户在页面上点了「停止 Agent」**（只拦写操作，只读放行） | 不是页面问题。停止一切写操作并汇报进度（`e.detail("scope")`），禁止自动 `agent.resume` |
| `STALE_ELEMENT_REF` | 快照短标号（如 `@e12`）对应的 DOM 节点已被页面移除 | 重新调用 `page.snapshot` 获取最新 `ref` 后再操作 |
| `EVAL_ERROR` 且 message 提到 CSP / unsafe-eval | 用了 `page.evaluate` 做字符串求值，被页面 CSP 拦 | 改走 CDP 求值（`page.evalCdp`；`rpc.ev()` / `<bb> eval` / MCP `browser_eval` 都走它） |
| `EVAL_ERROR`（其他 message） | 表达式在页面里抛了异常 | 看 message 修表达式；不是桥的问题 |
| `SESSION_NOT_ATTACHED` | 裸 HTTP 调用没先 `session.attach` 就 `session.send` | 先 `session.attach`，用完 `session.detach`；用 `rpc.withSession(tabId, fn)` 自动清理 |
| `TAB_UNHEALTHY` | 同 tab 已连续 3 次上下文级失败（本库主动熔断） | **换 tab**（`tabs.resolve` / `withPage`），不要原地重试 |
| `ERROR_PAGE` | 目标页处于浏览器错误页（网络失败 / DNS 错误 / 证书异常） | 检查 URL 或网络状态，不要原地重试或强行解冻 |
| `PAGE_CONTEXT_TIMEOUT` | 页面上下文失效（导航中 / 渲染器被冻结 / 坏 tab） | 先 `tabs.prepare`（后台冻结会自动 CDP 解冻重试）；仍不行用 `tabs.reload` 或换 tab |
| `TAB_DISCARDED` | 标签页已被浏览器丢弃卸载 | 需要显式 `tabs.activate`（会重载页面） |
| `UNKNOWN_METHOD` | 方法名不存在（host 按 `bridge.methods` 清单判定），或方法名正确但扩展版本不够新 | 看 `error.details.suggestions` 里最接近的方法名；名字没错就对照 `CHANGELOG.md` |
| `TAB_HIDDEN` | **仅 Chrome**：后台标签页不处理 CDP 鼠标 / 按键事件（`page.clickReal`、带 `pressEnter` 的 `page.typeReal`），报错时页面未被改动 | `page.ensureActive` 后重试；`rpc.clickReal` / `rpc.typeReal` 与 MCP 工具已自动处理 |
| `TAB_GONE` | 标签页已关闭（各入口统一报这个码） | 用 `tabs.resolve` 重新打开，不要原地重试 |
| `TAB_LEASED` | 标签页被另一个 Agent 用 `tabs.claim` 租用 | 换一个标签页，或等对方 `tabs.release` |
| `BRIDGE_TOO_OLD` | 桥版本低于 `scripts/lib/bridge.mjs` 的最低要求 | 按 `INSTALL.md` 更新仓库并重载扩展 |
| `DEBUGGER_BUSY` | 用户手动开着 DevTools | 不抢，告知用户关掉 DevTools 再试 |
| `UNSUPPORTED_URL` | 受保护协议（`chrome://` 等） | 桥不能注入也不能截图，换页面 |
| `BIDI_UNAVAILABLE` | **仅 Firefox**：Firefox 没以 Remote Agent 模式启动，或 BiDi 会话被别的自动化工具占用 | 不要重试；告知用户退出 Firefox 后按 `firefox/SKILL.md` 重新启动 |
| `CDP_UNSUPPORTED` | **仅 Firefox**：`session.send` 用了翻译层不支持的 CDP 方法 | 查 `firefox/SKILL.md` 支持表，换方法或改用 Chrome |

> **「页面看起来正常但取不到内容」优先怀疑懒渲染，不是选择器。** 实测 LinkedIn 档案页在
> 后台标签页下 SDUI 完全不渲染（条目 0 条、不报错），先 `page.ensureActive` 再读。
> 同类现象在瀑布流/无限滚动站点很常见。

## 约束零：优先复用、临场应变、持续沉淀

- **先复用已有积累**：根 `SKILL.md`「第一原则：优先复用 → 临场应变 → 持续沉淀」列出了子技能索引。任务站点命中索引（小红书 / BOSS 直聘 / ChatGPT / NotebookLM / LinkedIn / 脉脉 / Cloudflare 挑战）时，**必须先读对应子技能 `SKILL.md`，优先直接运行 `scripts/*.mjs`**；操作未收录站点时，基于 `scripts/lib/bridge.mjs`、`<bb>` 命令行与通用脚本（`preflight.mjs`、`silent-run.mjs`）构建。
- **为什么必须优先复用**：现成脚本里的限速、随机抖动、单 tab 内操作、验证码/404 自动拦截退出、`tabs.prepare` 静默注入，都是实测调优的结果。跳过已有积累直接手写裸脚本缺少这些防护，几轮就会触发站点限制。
- **遇变化要随机应变**：复用绝非机械照搬。当站点发生 A/B 测试、页面改版、新增非阻断提示弹窗，或任务需求超出脚本现有参数时：
  1. 先调参数适配（`--max-scrolls` / `--max-results` / `--channel` / `--filter` / 选择器参数）；
  2. 参数无法覆盖或选择器失效时，立即按 `debug/SKILL.md` 调用 `page.inspect` / `page.record` 探查当前真实 DOM，灵活切换技术路径（CSP 拦截切 `rpc.ev()`、点击无效在 `clickReal` 与 `clickEl` 间切换、后台懒渲染不推进调 `page.ensureActive`、提示型软弹窗点掉继续）；
  3. 以最相近的 `scripts/*.mjs` 为模板局部改写，先单条验证通过，再跑批量。
- **跑通后回写沉淀**：每次通过临场应变跑通的新解法，在任务收尾时归档沉淀——既有子技能的改版修复与新参数直接更新回对应 `scripts/*.mjs` 与 `<子技能>/SKILL.md`；跨站点共性踩坑写入本文件（`KNOWN_ISSUES.md`）或 `debug/SKILL.md`；可复用的新站点流程整理为参数化脚本放入 `scripts/` 并登记到根 `SKILL.md` 索引；纯一次性的临时探查脚本在结束前清理，不在 `<skill 目录>` 根目录遗留。

## 约束一：遇到风控/安全验证 → 立即停止，不要疯狂重试

- 现象特征：页面跳转到验证码页（如小红书的 `website-login/captcha` /「Security Verification」）、滑块验证、人机校验、或大量页面返回 404 /「页面不见了」。
- **正确做法**：一旦发现上述特征，**立即停止该站点的所有后续请求**。不要换参数重试、不要加大滚动轮数、不要重新批量打开页面、不要换个标签页再试。
- 停下来，向用户说明被拦截的原因，等待用户手动完成验证（或风控解除）后再继续。
- **为什么**：疯狂重试会加重风控，导致账号/会话被更长时间限制，甚至触发更严格的验证。等待是最快恢复路径。
- 桥本身（host / 扩展）几乎从不是这类问题的原因：先查 `/status` 确认 `extConnected:true`，确认桥正常后，把原因归于站点侧风控。
- **Cloudflare 挑战页**（`Just a moment...`、`Checking your browser`、Turnstile 人机验证框、`/cdn-cgi/challenge-platform/`）的识别与处置流程见 `captcha/SKILL.md`，一键检测等待脚本 `captcha/scripts/cf-wait.mjs <tabId>`。本约束的「立即停止」照样适用：停止的是驱动动作（不刷新、不点击、不导航、不换 tab），之后按该子技能的流程先等自动通过、再把 tab 交用户点击完成。

### 约束一·例外：小红书「`.reds-alert` 软风控弹窗」不算入本约束（2026-09-14 补充）

小红书在操作过快/被频繁请求时会弹出 `.reds-alert` 软风控弹窗，标题如「温馨提示 / 小贴士」，正文如「操作太频繁，请稍后再试 / 网络异常，点此重试 / 系统繁忙 / 广告屏蔽插件提示」等，**弹窗上只有「我知道了」按钮，点一下就消失，不需要人**——与上面「需要人验的硬风控」是两种东西，**不要混为一谈**。该弹窗在 DOM 里平时是 `display:none` 隐藏的，被频繁操作激活为 `block`；本质是「提示」不是「验证」。

- 错误地按硬风控处理：把「点一下就能过」的场景当成「被拦截、停下来等用户」，**浪费任务进度**。
- 正确处理：调用 `<skill 目录>/scripts/xhs-dismiss-softblock.mjs`（脚本在 skill 根的 `scripts/` 下，不在 `xhs/` 里）。该脚本区分软/硬风控：软风控自动点【我知道了】（退出码 0），硬风控不动并以退出码 2 报回，巡检本身异常是退出码 3（**别当成「没有弹窗」**）。调用方拿到硬风控退出码 2 才是真正需要停下来等用户。

## 约束二：优先页面内跳转/点开，少开标签页

- 目标站点的内容本身就能在页面内点开（如小红书每个笔记都是可点开的页面内弹窗），**优先在当前 tab 内 `page.navigate` 跳转或直接点开内容**，看完后**关闭弹窗**，再点下一条。
- **不要**为每条内容都新开一个浏览器标签页；确需新开时，用完立即 `tabs.close`。同一任务同时打开的标签页应控制在个位数，确需保留的只有搜索/列表页本身。
- **为什么**：大量并发标签页 = 大量并发请求 = 更容易触发风控；同时标签页过多会让快照、截图、tab 管理混乱，还会挤占「同一 tab 串行、跨 tab 并行」的队列。
- 全局同理：能用单页交互/跳转完成的，不要开新 tab。
- **自己开的 tab 必须自己关（含测试/临时脚本）**：用 `rpc.withPage(url, fn)` 时默认 `cleanup:true`，会自动关掉**本次新建**的 tab（复用用户已有的不动）。自己写脚本时，`tabs.resolve` / `tabs.create` 拿到 `reused === false` 就应在 `finally` 里 `tabs.close`。

## 约束三：默认静默操作，不抢用户焦点

- 桥的读/写/点击/截图默认全部静默：不切换激活 tab、不把浏览器窗口拉到前台。脚本里用 `tabs.prepare`（注入 content script + 防后台冻结）代替过去的 `tabs.activate`。
- **何时才显式激活**：登录/扫码/验证码/2FA/选文件（需用户眼睛）、最终核对可视化结果（`page.activateAndShot`）、被 OneTab/浏览器丢弃冻结的 tab（激活即唤醒重载；`tabs.prepare` 对被冻结 tab 返回 `TAB_DISCARDED`，`tabs.list` 的 tab 带 `discarded` 字段可预判）。
- **页面必须激活才能继续时，用 `page.ensureActive`，不要用 `tabs.activate`**：`ensureActive` **只切标签页、不聚焦窗口**，且**用完空闲 20s 后自动把活动标签页还给用户**（提前归还调 `page.restoreActive`）；`tabs.activate` 会连窗口一起拉到前台并且永不归还。
- 截图默认 CDP 静默；CDP 失败不再自动激活窗口（报 `SCREENSHOT_FAILED`），需要时显式 `allowActivate:true` 或 `page.activateAndShot`。
- BOSS 薪资 OCR 走 macOS 窗口截图，需要 Chrome 窗口可见：静默模式下该步先 `tabs.activate` 再截。
- **打开网址走 `tabs.resolve`，不要自己挑 tab**：只复用**非活动**的同类 tab（排除聚焦窗口的活动页、pinned、discarded），没有就 `active:false` 静默新开后台 tab。**不要再写「fallback 到 active tab」**。

## 后台标签页与上下文恢复要点

- **后台冻结自愈**：Chrome Memory Saver 冻结后台渲染器时，`ensureInjected` 遇 `PAGE_CONTEXT_TIMEOUT` 会自动通过 CDP（`Page.setWebLifecycleState: active`）解冻并重试一次（60s 内最多 5 次）；若遇 `ERROR_PAGE` 或 `TAB_DISCARDED` 则不会强行解冻。
- **后台渲染暂停**：Chrome 对后台 tab 暂停 `requestAnimationFrame`（0 帧）且不处理 CDP 鼠标/按键事件（`TAB_HIDDEN`）。滚动懒加载列表直接用 `rpc.scrollLoad()`（仅当 `e.detail("recoverable") === true` 时才 `ensureActive` 重试，不要解析 `message` 文本）；`rpc.clickReal()` / `rpc.typeReal()` 遇 `TAB_HIDDEN` 会自动临时激活后重试一次。
- **CSP / Trusted Types 兜底**：`page.evaluate` 被页面 CSP 拦时会自动降级到 CDP `Runtime.evaluate`；但已知严格 CSP 站点（如 ChatGPT / NotebookLM）应直接用 `page.evalCdp`（`rpc.ev()` / `<bb> eval`）。
- 完整参数、返回结构与历史演进细节见 [`reference/core.md`](reference/core.md) 与 [`CHANGELOG.md`](CHANGELOG.md)（v0.3.10+ / v0.3.11+ / v0.3.13+ / v0.3.15+）。

## 已知副作用：接管期间页面自己的 `document.title` 被改写（2026-10-30 实测）

- 现象：agent 持有某 tab 期间，`document.title` 与页面 `<title>` 元素的文本都变成 `● [Agent 名 #id] 接管中 | 原标题`，release 后恢复。
- 为什么值得记：这不只是 tab 条上的装饰——**页面自己读 `document.title` 也会读到前缀**（实测 `document.querySelector('title').textContent` 同样被改）。所以：
  - 依赖标题的 SPA（路由同步标题、埋点、播放器状态）在接管期间读到的是错值；
  - 站点可以拿「标题被加了 `● ... 接管中` 前缀」直接判定当前 tab 正被 agent 操作，属于页面可见指纹（和 `navigator.webdriver`、`#agent-bridge-stop` 节点同级别）。
- 现状：indicator 已改为**按需顶层注入**——未被 Agent 操作的标签页和 iframe 零注入；被 Agent 接管的 tab 仍会在标题加前缀并注入 `#agent-bridge-*` 节点以让用户可见并随时叫停。
- 相关：`scripts/silent-run.mjs` 的 `read` 步骤会把该前缀剥掉再展示，并在报告里标注「标题被指示器加了前缀」。

## 排查入口：优先 `bridge.recentErrors` 与 `host.log`

- 近期错误明细与分布优先调 `rpc.recentErrors()`（或 `<bb> errors [tabId]` / `GET /errors`），免去手动翻日志。
- 完整日志在 `~/.chrome-agent-bridge/host.log`（超过 5MB 自动轮转；Firefox 在 `host-firefox.log`），按错误码与 tab 统计：
  ```bash
  cd ~/.chrome-agent-bridge
  grep -o "code=[A-Z_]*" host.log | sort | uniq -c | sort -rn        # 报错码分布
  grep "code=UNKNOWN_METHOD" host.log | grep -o "method=[a-zA-Z.]*" | sort | uniq -c | sort -rn
  grep "tab=<id>" host.log | grep -E "TIMEOUT|note=dispatch" | head -20   # 单 tab 时间线
  ```
- 注意：`chrome://` 页面（如 `chrome://extensions`）受浏览器协议限制，桥既不能注入也不能截图（`page.screenshot` 报 `SCREENSHOT_FAILED`）。
- 拿不准是桥挂了还是页面超时时，先 `curl -s http://127.0.0.1:8778/status`：能返回 JSON 说明桥正常，问题在页面侧。

## ChatGPT 网页版专项已知坑（2026-09-10 实测）

- 图片-only 的 assistant 轮有 `conversation-turn` 容器但**没有** `data-message-author-role` 属性——按 role 取消息会漏掉图片轮；统一以 `[data-testid^="conversation-turn"]` 为准读取。
- 生成图片 URL 是带会话签名的临时地址（`backend-api/estuary/content?id=…&ts=…&sig=…`），必须在页面上下文内 fetch（带 cookie）下载，外部直连可能 403/过期。
- 生图通常 30~90s；「等待完成」不能只看 stop 按钮，纯图片回复要以「新 turn 出现 + 图片数增加 + 生成结束」判完成，否则会等到超时。
- 生图额度/服务暂时不可用时，ChatGPT 会以文本回复 `It looks like image creation is temporarily unavailable...`——按文本正常返回，不要自动重试生图。
