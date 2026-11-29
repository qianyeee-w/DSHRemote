# Claude Code 经 ACP 适配器接入：实测记录

> 状态：调研记录（2026-11-29）。为 [ADR 0017](../decisions/0017-standalone-host-multi-agent.md)「Claude Code 第一步走通用 ACP 适配器」做的实测。**不是实现**，没有改任何代码。
>
> 结论先行：**ACP 这条路够用**。Kite 的主要功能（聊天、思考过程、工具调用、审批、提问、停止、插话、模型和思考强度、权限模式、用量和额度、标题、分支、列出和恢复会话）都能拿到，审批还多了「以后都允许」。拿不到的是**计划**：本机这一版 Claude Code 的会话里没有待办工具。有两个必须在 host 里处理的坑：会话的默认权限模式继承用户本机设置；`session/list` 会列出终端里正在用的会话。合规和「能否被识别」见第 7 节。

## 1. 环境和方法

| 项 | 值 |
|---|---|
| 适配器 | `@agentclientprotocol/claude-agent-acp@0.113.0`（Apache-2.0）。旧包 `@zed-industries/claude-code-acp`、`@zed-industries/claude-agent-acp` 已废弃，改名到这里 |
| 依赖的 SDK | `@anthropic-ai/claude-agent-sdk@0.3.331`（Anthropic 商业许可） |
| Claude Code | 本机 `2.1.332`，用 `CLAUDE_CODE_EXECUTABLE` 指向，不用 SDK 自带的二进制（安装时 `--omit=optional`） |
| 协议 | `CLAUDE_AGENT_ACP_PROTOCOL=v1`（适配器也支持 ACP v2 预览，v2 还没定稿） |
| 模型 | `ANTHROPIC_MODEL=haiku`，本机 `/login` 的订阅登录 |
| 客户端 | 自己写的实测脚本（不依赖第三方包）：启动适配器，按步骤发 JSON-RPC，记录全部收发消息。脚本和原始记录在会话的临时目录里，没有提交 |

跑了四轮。第一轮（haiku）发现默认权限模式是 `auto`，审批没有弹出、提问工具被禁用；第二轮（haiku）切到 `default` 模式并在能力声明里打开表单 elicitation，全部重测；第三、四轮换成 Sonnet 补测计划和思考过程，第四轮加了 `CLAUDE_CODE_ENABLE_TASKS=1` 和 `CLAUDE_CODE_THINKING_DISPLAY=summarized`。

## 2. 能力对照

`initialize` 返回的 `agentCapabilities`：`loadSession`；`sessionCapabilities` 有 `list`、`resume`、`fork`、`close`、`delete`、`status`、`options`、`title`、`additionalDirectories`；`promptCapabilities` 有 `image`、`embeddedContext`；`_meta.steering.supported: true`、`_meta.claudeCode.promptQueueing: true`。`authMethods` 为空（沿用本机登录）。

| Kite 需要的功能 | ACP 里怎么拿到 | 实测 |
|---|---|---|
| 新建会话 | `session/new { cwd, mcpServers: [] }` | ✓ |
| 列出会话 | `session/list`（可按 `cwd` 过滤）：`sessionId`、`cwd`、`title`、`updatedAt` | ✓ 11 ms。**会列出本机所有 Claude Code 会话**，见 4.2 |
| 打开历史会话 | `session/load`：**回放全部历史**（`user_message_chunk`、`agent_message_chunk`、`tool_call`、`tool_call_update`） | ✓ 新进程打开，1.8 秒，回放 9 条用户消息、9 段回复、5 次工具调用 |
| 接着对话 | `session/resume` 后 `session/prompt` | ✓ 模型记得之前创建过的文件 |
| 发消息、逐字输出 | `session/prompt`；`agent_message_chunk` 推送；返回 `stopReason`（`end_turn`、`cancelled`）和 `usage` | ✓ |
| 运行中插话 | 轮次进行时再发 `session/prompt` | ✓ 两个请求都正常结束（`end_turn`） |
| 停止 | `session/cancel` 通知 | ✓ 4 秒后取消，`stopReason: cancelled` |
| 工具调用 | `tool_call` / `tool_call_update`：`title`（命令原文）、`kind`（`execute` 等）、`status`、`locations`，`_meta.claudeCode.toolName` 是 Claude 的工具名 | ✓ |
| **审批** | 适配器发 `session/request_permission`，带工具调用详情和选项：`allow_once`「Yes」、`allow_always`「Yes, and allow access to … and echo kite * commands」、`reject_once`「No」 | ✓ **挂 20 秒再回答没有超时**；拒绝后命令没有执行 |
| **提问** | `AskUserQuestion` 走 `elicitation/create`（`mode: form`）：JSON Schema 表单，每题一个 `question_<n>`（`oneOf` 选项，多选是 `anyOf`），加一个自由填写的 `question_<n>_custom`；回答 `{ action: 'accept', content }`，`decline` 表示跳过，`cancel` 中止 | ✓ 前提：**客户端要声明 `elicitation: { form: {} }`**，否则适配器直接禁用 `AskUserQuestion` |
| 模型、思考强度、权限模式 | `configOptions`：`model`（14 个，无 provider 分组）、`effort`（6 档）、`mode`（`default` Manual、`acceptEdits`、`plan`、`auto`、`bypassPermissions`）；用 `session/set_config_option` 切换 | ✓ |
| 用量、上下文、额度 | `prompt` 返回 `usage`（输入、输出、缓存读写）；`usage_update` 推送上下文占用（`used`/`size`）和额度（`_claude/rateLimit`：5 小时、7 天的使用率和重置时间） | ✓ |
| 会话标题 | `session_info_update { title }` 自动生成 | ✓ |
| 对话分支 | `session/fork`，新会话标题自动加「(fork)」 | ✓ 267 ms |
| 图片 | `promptCapabilities.image` | 未测 |
| 计划 | 适配器把 `TodoWrite` 和 `TaskCreate`/`TaskUpdate` 转成 `plan` 推送（源码 `sdk-to-acp.js`） | **本机拿不到**：Claude Code 2.1.332 的会话里没有待办工具（ToolSearch 返回「No matching deferred tools found」，加 `CLAUDE_CODE_ENABLE_TASKS=1` 也一样；本机交互会话的工具列表里同样没有）。不是适配器禁用的。计划要作为可选能力 |
| 思考过程 | `agent_thought_chunk` | ✓ 要设环境变量 `CLAUDE_CODE_THINKING_DISPLAY=summarized`（默认 `omitted`，只有空的思考块）。Sonnet 一轮收到 73 段思考摘要 |

## 3. 和 DSH 的差别（对协议能力声明的影响）

- 没有工作区：会话只有 `cwd`。host 要自己维护目录列表（之前的调研已经提过）。
- 模型没有 provider，`provider` 要固定一个值。
- 审批多一个「以后都允许」（`allow_always`），会写进 Claude Code 的允许规则。
- 提问是通用表单，比 DSH 的提问多「其他」自由填写，也支持多题。
- 权限模式是 Claude 的五种，含义和 DSH 的预设不同。
- 有额度信息（5 小时、7 天），DSH 没有。

## 4. host 必须处理的坑

### 4.1 默认权限模式继承用户本机设置

第一轮实测里，新会话的模式是 `auto`（「Claude handles permission decisions」），因为本机 Claude Code 设置的就是 auto 模式。结果审批**一次都没弹出**，「拒绝」那一步的 `rm` 也直接执行了。

**host 新建或打开会话后，必须显式设置权限模式**（默认 `default`），不能依赖用户本机的设置；手机上显示的模式以 host 设置后返回的 `configOptions` 为准。`bypassPermissions` 要不要让手机切换，按 ADR 0017 先在 `security.md` 里写明边界。

### 4.2 `session/list` 会列出终端里正在用的会话

实测的列表里出现了**这次调研本身所在的 Claude Code 会话**（终端里开着）。`session/load` 和 `session/resume` 不会拒绝打开它；之前的 [Claude Code 调研](claude-code-adapter.md) 4.1 实测过，两个进程同时写同一个会话会**悄悄丢掉一支历史**。这一轮让两个进程（B、C）同时打开同一个会话并各发一条消息，两边都没有报错，和之前的结论一致。

host 的做法不变：打开前用 `claude agents --json` 确认这个会话没有活着的进程；有的话手机上只读，并说明原因。host 自己托管的会话也要自己记住，不让同一个会话开第二个。

### 4.3 资源

一个 `claude` 进程常驻约 400 MB（本机实测 413 MB）。host 要做空闲回收和并发上限。

## 5. 对 Kite 的建议

1. **Claude Code 先只用 ACP 适配器**，不急着写 SDK 原生适配器：第 2 节的功能基本都有，「以后都允许」、额度、分支也拿得到。
2. 通用 ACP 适配器的设计按这次的消息格式来：能力声明要带 `elicitation.form`；审批选项按 `kind` 映射（`allow_once`、`allow_always`、`reject_once`、`reject_always`）；模型、思考强度、模式统一按 `configOptions` 处理（`category` 是 `model`、`thought_level`、`mode`），不为每个 agent 写特例。
3. host 启动适配器时设 `CLAUDE_CODE_THINKING_DISPLAY=summarized`，手机才看得到思考过程。计划在能力声明里按「收到过 `plan` 推送才显示」处理，不承诺。
4. 适配器版本发得很快（0.113），和 DSH 一样要锁定版本，纳入兼容性检测。
5. 合规和风控的约束见第 7 节。

## 6. 还没验证的问题

- 计划：Claude Code 以后的版本或其他配置下待办工具是否会出现。
- 图片附件。
- 一个适配器进程同时托管多个会话时的内存和行为。
- `elicitation` 等待很久（例如几分钟）再回答是否仍有效。
- Windows 上的表现。
- ACP v2（预览）：比 v1 多了 `session/status`、`replay_complete` 等，但还没定稿，现在不用。

## 7. 合规与「能否被识别」（2026-11-29）

**条款原文**（[Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)，当天读取）：

- 有利：OAuth 登录「is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to support ordinary use of Claude Code」；「Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription」。
- 禁止的是：第三方开发者「offer Claude.ai login into their own applications」、「route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users」、「collect, store, or intermediate Claude.ai credentials or session tokens」。
- 有解释空间：「Developers building products or services …, including those using the Agent SDK, should use API key authentication」。只自用的工具算不算「产品或服务」，没有写明。
- 额度：「Advertised usage limits … assume ordinary, individual usage of Claude Code and the Agent SDK」。
- 执行：「Anthropic reserves the right to take measures to enforce these restrictions and may do so without prior notice」。

**判断**：Kite 只自用（ADR 0015），一个人、自己的订阅、未经修改的 `claude`、不经手凭据，是风险最低的用法，但不是法律意义上的保证。要完全没有歧义，就用 API key。

**能否被识别**：能看出是 Agent SDK 调用，看不出是 Kite。
- SDK 启动 `claude` 时设 `CLAUDE_CODE_ENTRYPOINT=sdk-ts`（`sdk.mjs`）；Claude Code 二进制里有 `CLAUDE_CODE_ENTRYPOINT_ON_REQUESTS`，说明来源标识会随请求发到服务器。
- 可选的 `CLAUDE_AGENT_SDK_CLIENT_APP` 可以写明具体应用，Kite 现在不设。
- 风控的具体规则没有公开。

**host 必须遵守**（以后写进 `security.md`）：

1. 不读取、不保存、不转发任何 Claude 凭据，登录始终由 `claude` 自己完成；
2. 只调用未经修改的 `claude`；**不改写、不伪装请求来源**（保留 `sdk-ts`），伪装反而是规避检测；
3. 限制同时运行的会话数，空闲回收，用量保持在个人正常水平；
4. 提供可选的 API key 模式（`ANTHROPIC_API_KEY` 只传给适配器进程，不进日志、不进仓库）。
