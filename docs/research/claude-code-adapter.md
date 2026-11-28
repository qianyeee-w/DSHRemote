# Claude Code 适配调研

> 状态：调研记录（2026-11-24）。**不是决策**，也不在 v1 范围内（`spec-v1.md`、`AGENTS.md`「第一版不做的事」）。要动手之前先写 ADR。
>
> 结论先行：**可以做，主路线是插件用 Agent SDK 自己托管会话**。手机能完整操作「插件启动或接管的会话」，和现在的 DSH 体验基本相当；但**电脑终端里正在运行的 `claude` 会话**手机只能看（只读）和看状态，想在手机上审批或发消息只有研究预览阶段的 Channels 能做到，限制很多。

## 1. 资料来源与验证方法

| 来源 | 版本 / 时间 |
|---|---|
| 本机 Claude Code | `2.1.330`（`claude --version`） |
| Agent SDK 类型定义 `sdk.d.ts`（10,914 行，接口的事实来源） | `@anthropic-ai/claude-agent-sdk@0.3.330`（npm `latest`，2026-11-20） |
| 官方文档 | code.claude.com：agent-sdk/overview、sessions、permissions、user-input、hooks、channels、channels-reference、agent-view、cross-session-messaging、authentication、legal-and-compliance、remote-control |
| 本机实测 | 第 6 节。用 `haiku` 在临时目录跑了 4 次小实验，合计不到 0.05 美元 |

文档页面很长，其中部分页面（hooks、agent-view 的后半段）只读到了模型摘要，下文凡依据摘要的地方会标「（摘要）」。

## 2. 可以接入的几条路

| 路线 | 是什么 | 公开接口 | 结论 |
|---|---|---|---|
| **A. Agent SDK 托管会话** | 插件用 `query()` 启动一个 `claude` 子进程，通过 stdio 控制它 | 是（SDK 正式接口） | **主路线**。功能最全 |
| B. 读会话记录 | SDK 的 `listSessions()`、`getSessionMessages()` 直接读 `~/.claude/projects/` 下的 JSONL | 是（SDK 函数）；JSONL 格式本身**不是**公开格式 | 用来列出和只读查看**所有**会话，包括终端里正在跑的 |
| C. `claude agents --json` | 打印当前活着的会话（交互和后台）和状态 | 是。文档称它是「从外部读取会话状态的正式方式」（摘要） | 用来判断某个会话是否正在被终端占用 |
| D. Channels（研究预览） | 一个 MCP 服务器被 `claude --channels` 加载后，可以往**正在运行的终端会话**里推消息、转发审批 | 是，但是研究预览，自定义 channel 要开发者开关 | 唯一能操作活着的终端会话的公开方式，限制见第 5 节 |
| E. Hooks（`PermissionRequest` 等） | 用户在 `settings.json` 或 Claude Code 插件里配置钩子，事件发生时调用命令或 HTTP 地址 | 是 | 可以做通知和审批转发，但要改用户的 Claude Code 配置 |
| F. 后台会话 / 守护进程（`claude --bg`、`claude attach`） | 守护进程托管会话，终端可以断开再连 | 只有命令行；SDK 里提到「重新连到守护进程」的内部机制，**没有公开的外部连接接口** | 不用 |
| G. 跨会话消息的 socket（`~/.claude/sessions/<pid>.json` 和 `.key`） | 会话之间互发消息用的本地 socket | 只对钩子和 Bash 暴露环境变量，从外部读 key 文件属于内部做法 | **不用**，违反「只用公开接口」的原则（ADR 0005 的精神） |
| H. 官方 Remote Control | 官方 Claude App 操控本机会话，经 Anthropic 服务器中转 | 官方功能 | 不是接入方式，而是**竞品**：DSHRemote 的差异只剩「纯局域网、不过云」 |

## 3. 路线 A：SDK 托管会话的能力对照

下表把 `docs/protocol.md` 的每个接口对到 SDK。「实测」指第 6 节的实验验证过。

| DSHRemote 接口 | Claude Code 对应 | 难度 / 差异 |
|---|---|---|
| `GET /v1/workspaces` | **没有工作区概念**。会话按 `cwd` 归类，可以从 `listSessions()` 的 `cwd` 去重得出 | 中。工作区要由插件自己维护（登记过的目录 + 出现过的 `cwd`） |
| `GET/POST /v1/directories` | 和 DSH 无关，原样复用 | 无 |
| `POST /v1/workspaces` | 只是插件记下一个目录，没有 DSH `workspace/create` 那样的调用 | 低 |
| `GET /v1/sessions` | `listSessions({ limit, offset, dir })`：`sessionId`、`summary`、`customTitle`、`cwd`、`lastModified`、`createdAt`、`archived`（实测 10ms） | 中。`status` 要合并两个来源：插件自己托管的进程，加上 `claude agents --json` 里终端会话的 `idle`/`busy` |
| `POST /v1/sessions` | `query({ prompt, options: { cwd } })`，会话 id 从 `system/init` 消息里拿；也可以用 `sessionId` 选项预先指定 UUID | 低 |
| `GET .../messages`（历史分页） | `getSessionMessages(id, { limit, offset })`（实测 129 条 13ms） | 中。`offset` 从最早的消息往后数，「从最新往前翻」要先拿总数；消息是 Anthropic API 的原始内容块，要自己转成 5.2 的结构 |
| 消息里的思考 | `thinking` 块 | **差异**：实测订阅账号下思考文字是空的，只有签名（默认 `omitted`），可以用 `setMaxThinkingTokens(n, 'summarized')` 要摘要，未实测 |
| 消息里的工具调用 | `tool_use` / `tool_result` 块，另有结构化的 `tool_use_result` | 中。要为 Claude 的工具（Bash、Read、Edit、Write、Grep、Glob、WebFetch、Agent/Task 等）重写 `summary` 规则 |
| 轮次（5.4） | **没有 `turn/start`、`turn/end` 事件**。要从「用户亲自输入的消息」划分轮次；结束原因来自 `result` 消息的 `subtype`、`terminal_reason`、`is_error` | 中。历史会话只能从记录里推断 |
| `POST .../prompt` | 流式输入，`SDKUserMessage` 的 `priority: 'now' \| 'next' \| 'later'` | **低**。`steer` ≈ `now`，`queue` ≈ `next`；图片用 base64 内容块（官方文档） |
| `GET .../images/{id}` | 记录里的用户消息内嵌 base64 图片 | 中。要自己按内容算 id |
| `POST .../fork` | `forkSession(id, { upToMessageId, title })`，静态函数，**不需要启动进程** | **低**。官方直接支持标题 |
| `POST .../cancel` | `query.interrupt()` | 低。只对插件托管的进程有效 |
| `GET /v1/models` | `query.supportedModels()`（实测 14 个：`default`、`opus`、`sonnet`、`haiku`、`fable`……） | 低。**没有 provider 概念**，`provider` 要固定填一个值；需要一个活着的进程才能问 |
| `POST .../model` | `query.setModel()` | 低 |
| `GET /v1/permission-presets` | 固定六种：`default`、`acceptEdits`、`plan`、`auto`、`dontAsk`、`bypassPermissions` | 低。含义和 DSH 的预设不同，需要中文说明 |
| `POST .../permission-preset` | `query.setPermissionMode()` | 低 |
| 审批（5.3） | `canUseTool(tool, input, { title, description, suggestions, requestId, toolUseID, … })`（实测）；回答 `{ behavior: 'allow', updatedInput, updatedPermissions? }` 或 `{ behavior: 'deny', message }`。**可以一直挂着等**（SDK 注释：没有超时） | 低到中。**比 DSH 多一种选择**：`suggestions` 可以做成「以后都允许」（实测带了「允许这条命令写进本地设置」「这个目录」「本会话自动接受编辑」三个建议） |
| 提问（5.3） | `AskUserQuestion` 也走 `canUseTool`（实测）；回答方式是 `updatedInput.answers` = `{ 问题文本: 选中的 label }` | 低。多选和自由文本的写法要再确认 |
| `GET .../usage` | 活着的进程：`getContextUsage()` 有 `totalTokens`、`maxTokens`（实测 haiku 的窗口是 1,000,000）；累计：`result.modelUsage`（实测有缓存读写分项和 `costUSD`） | 中。历史会话只能从记录里每条助手消息的 `usage` 加总（同一个 `message.id` 只算一次） |
| `GET .../plan` | 没有专门的接口。任务清单在 `TodoWrite`（新版也有 `TaskCreate`/`TaskUpdate`）工具的输入里；目标对应 `SetGoal` 工具 | 中。要从工具调用里重建，工具名在不同版本之间可能会变 |
| 实时流 `/v1/stream` | `for await (const m of query)`：`assistant`、`user`、`result`、`system/*`、`rate_limit_event`；`includePartialMessages` 可以拿逐字输出 | 中。**只覆盖插件托管的会话**；终端会话只能定时重读记录 |

**能力上的结论**：插件托管的会话，`protocol.md` 里的功能几乎都能做到，有几项比 DSH 更好（「以后都允许」、分支带标题、`priority`），差距在于没有工作区、没有轮次事件、没有 provider，计划要从工具调用里推。

## 4. 最大的问题：会话同时只能在一个地方跑

### 4.1 实测：两个进程同时写同一个会话会悄悄丢历史

第 6 节实验 3、4：进程 A 用 `resume` 打开会话并保持连接，进程 B 也 `resume` 同一个会话发一条消息。

- B 能看到 A **之前已经写进去的**内容；
- A **收不到** B 发的消息，内存里的对话没有 B 那一轮；
- A 再发消息时，记录在同一个父节点下分成了两支；
- `getSessionMessages()` 只返回最新的一支，**B 那一轮在默认视图里消失了**，没有任何报错。

SDK 和文档都没有锁，也没有提示（只有「会话正在后台运行时拒绝恢复」`session_held_by_background` 这一种保护）。

**对产品的含义**：手机绝对不能去 `resume` 一个正在终端里开着的会话。插件必须在接管之前用 `claude agents --json` 确认这个 `sessionId` 没有活着的进程，并在 App 上说明「这个会话正在电脑终端里打开，只能查看」。终端在插件接管期间又打开了同一个会话（`claude --resume`）时，同样会分叉，这个插件拦不住，只能在文档里说明。

### 4.2 能做到的体验

| 会话的来源 | 手机能做什么 |
|---|---|
| 手机新建，或插件接管的（终端没有开着） | 全部功能 |
| 终端里正在跑的交互会话 | 看历史（定时重读记录，有延迟）、看「空闲 / 忙」状态；**不能**发消息、审批、停止、切换模型。除非用户启用了第 5 节的 Channels |
| 终端里已经退出的历史会话 | 看历史；点「继续」后由插件接管，变成第一类 |

和 DSH 的差距：DSH 的 Desktop 和手机看的是**同一个运行中的会话**，两边都能操作。Claude Code 下这种体验只能用 Channels 部分做到。

## 5. 路线 D、E：操作正在运行的终端会话

### 5.1 Channels（研究预览）

- 原理：一个声明了 `experimental['claude/channel']` 能力的 MCP 服务器，用 `notifications/claude/channel` 往会话里推事件；模型调用 channel 提供的 `reply` 工具回复。
- **审批转发**：再声明 `claude/channel/permission`，Claude Code 会把审批请求（`request_id`、`tool_name`、`description`、`input_preview`）发给 channel；channel 回 `allow`/`deny`。**终端和 channel 哪边先回答就用哪边的，另一边自动关掉**，跟 DSH 的多端处理语义一样。
- **限制**：
  - 研究预览，接口可能会变；
  - 用户必须用 `claude --channels …` 启动；**自定义 channel 还要加 `--dangerously-load-development-channels`，每次启动都要确认**，除非进了官方允许列表；
  - Team/Enterprise 账号需要管理员打开；Pro/Max 每个会话自己选择开启；
  - channel 由 `claude` 作为子进程拉起、走 stdio，一个会话一个；要再通过本机 socket 和 DSHRemote 插件通信；
  - 推进去的消息以 `<channel>` 事件的形式出现，**不等于用户在终端里打字**，模型会把它当成外部事件处理；
  - 文档只写了转发工具审批；`AskUserQuestion` **没说**能不能转发；停止、切换模型、切换权限模式都做不到；
  - 文档没说 channel 能拿到会话 id、状态或记录。
- 判断：可以作为第二阶段的「增强」选项，不适合当主路线。

### 5.2 Hooks

- `PermissionRequest` 钩子拿到 `tool_name`、`tool_input`、`permission_suggestions`、`session_id`，可以返回允许或拒绝（含「以后都允许」）。可以是 `type: "http"`，直接 POST 到本机地址。默认超时 600 秒。
- 文档原话是「钩子和宿主（SDK 的 `canUseTool`）同时运行，谁先决定用谁」；**交互终端里对话框是否同时显示、谁先谁后，文档没写清楚**，需要实测。
- `Notification`（`permission_prompt`，等待约 6 秒后触发）、`Stop`、`SessionStart`/`SessionEnd` 可以用来给手机发通知和刷新状态。
- 钩子可以打包进一个 Claude Code 插件，让用户用 `/plugin` 安装，不必手改 `settings.json`。
- 代价：插件要往用户的 Claude Code 配置里装东西；钩子不能推消息、不能停止。

## 6. 本机实验记录（2026-11-24）

环境：Linux，Claude Code 2.1.330，SDK 0.3.330（`--omit=optional` 安装，用 `pathToClaudeCodeExecutable` 指向本机的 `claude`），模型 `haiku`，`settingSources: []`，工作目录在临时目录。没有设置 `ANTHROPIC_API_KEY`，用的是本机 `/login` 的订阅凭据。

1. **基本运行**：`accountInfo()` 返回 `subscriptionType: "Claude Pro"`、`apiProvider: "firstParty"`，说明 SDK 会沿用本机登录。`echo` 被当成只读命令自动放行，**没有触发 `canUseTool`**（只读命令不需要审批）。`result` 带 `usage`、`modelUsage`（含 `costUSD`）、`terminal_reason: "completed"`；`getContextUsage()` 返回 `totalTokens: 15439`、`maxTokens: 1000000`。还会收到 `rate_limit_event`（5 小时和 7 天额度的使用率），可以显示在 App 上。
2. **审批和提问**：`touch probe.txt` 触发 `canUseTool`，带 `description`、`requestId`、`toolUseID` 和三个 `suggestions`；`AskUserQuestion` 也走 `canUseTool`，按 `answers: { 问题: label }` 回答后模型收到「…="Blue"」。挂起 1.5 秒再回答没有问题。思考块的文字为空，只有签名。
3. **两个进程先后 resume**：B 能读到 A 先写的内容，A 收不到 B 的消息。
4. **两个进程交错写**：记录在同一个父节点下分叉，`getSessionMessages()` 只显示最新的一支，B 那一轮消失（4.1）。
5. **进程开销**：本机三个交互 `claude` 进程的常驻内存在 360–460 MB 之间。插件每托管一个活跃会话就要一个这样的进程，必须在空闲后关掉。
6. **SDK 托管的会话不在 `claude agents --json` 里**（实验进程运行时列表为空，`--cwd` 过滤）。所以「这个会话是否被占用」对 SDK 进程不可见，插件只能管住自己。

实验产生的会话记录在 `~/.claude/projects/-tmp-claude-1000--home-qianyeee-workspace-DSHRemote-…-scratchpad-work/`，可以删除。

## 7. 认证、条款和品牌

这几条决定了**能不能把它发布给别人用**，需要用户自己判断。

- **认证**：SDK 会按 Claude Code 的优先顺序找凭据，没有 API key 时用本机 `/login` 的订阅（实测成立）。官方快速入门只写了 API key。
- **条款原文**（legal-and-compliance、agent-sdk/overview）：
  - 「Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK.」
  - OAuth「is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise subscription plans」；开发产品「should use API key authentication」；不得「route requests through … plan credentials on behalf of their users」，不得「collect, store, or intermediate Claude.ai credentials」。
  - 预装 Claude Code 的产品：每个终端用户必须用「their own Anthropic API key, Claude subscription plan credentials, or 3P inference provider credential」认证。
  - 订阅的额度「assume ordinary, individual usage of Claude Code and the Agent SDK」。
- **判断**：
  - **自用**（自己的电脑、自己的登录、自己的手机）：插件不提供登录、不碰凭据，只是调用用户本机已经登录的 `claude`，风险低，但条款没有明确写「允许」。
  - **公开发布**：DSHRemote 本身不提供登录也不转存凭据，比较接近「用户自己的凭据」那一条；但 overview 那句「不允许第三方产品提供 claude.ai 登录或额度」有解释空间。**公开发布前应该要求或至少推荐 API key，或者先问 Anthropic**。这一点不确定，不要当成已经允许。
- **品牌**：产品和功能名不能叫「Claude Code」，可以写「支持 Claude Code」「runs Claude Code」。
- **许可**：SDK 的 LICENSE 是「© Anthropic PBC. All rights reserved」，受 Anthropic 商业条款约束。插件依赖它时不能把它打包进开源仓库，只能让用户自己安装（或作为 npm 依赖安装）。SDK 默认还会通过可选依赖下载一个原生 `claude` 二进制，可以用 `pathToClaudeCodeExecutable` 指向用户已经装好的。

## 8. 对现有项目的影响

| 方面 | 影响 |
|---|---|
| 插件运行方式 | 现在是 DSH 的 cordis 插件。Claude Code 没有可以常驻加载第三方代码的宿主（Claude Code 插件随会话启动和退出），**必须做成独立的常驻服务**：开机自启（systemd 用户服务 / Windows 计划任务或服务）、配置文件、数据目录（不能再放在 `<DSH_HOME>` 下）、升级方式。这是整件事里最大的新工作 |
| 进程管理 | 每个活跃会话一个 `claude` 子进程（约 400 MB）；要做空闲回收（例如空闲 10 分钟关掉）、并发上限、崩溃恢复，以及挂起中的审批在进程重启后怎么办（SDK 的 `reinitialize()` 能补发未处理的审批） |
| 协议 | 需要能力声明，例如 `/v1/info` 加 `agent: "claude-code"` 和 `capabilities`：没有工作区登记、`provider` 固定、会话可能「只读」（终端占用）、审批多一个「以后都允许」、权限模式不同、多了额度信息 |
| App | 会话卡片要显示「只读：正在电脑终端中打开」；审批卡片加「以后都允许」；权限模式的中文名换一套；模型选择去掉 provider 分组；品牌文字 |
| 测试 | 现有的 `fake-llm.mjs` 是假的 Anthropic Messages 服务。Claude Code 支持 `ANTHROPIC_BASE_URL`，**大概率**可以复用它让契约测试不花钱（未实测：Claude Code 可能还会调 `count_tokens` 等接口、要求特定的 beta 头） |
| 安全 | 局域网 TLS、配对、设备 token 都不变。新增：插件以用户身份跑 `claude`，`bypassPermissions` 要不要让手机切换需要在 `security.md` 里明确；凭据永远不经过插件 |
| 兼容维护 | Claude Code 发版非常频繁（版本号已到 2.1.330，SDK 和 CLI 同步发布），SDK 注释里有大量「较新的 CLI 才有」的字段。需要和 DSH 一样做版本检测，并**锁定 SDK 版本** |

## 9. 工作量估计

按 M1 的实际节奏粗估，单人加 agent 辅助，不确定性大：

| 工作 | 估计 |
|---|---|
| 独立常驻服务（入口、配置、自启、数据目录、配对页） | 3–5 天 |
| 会话进程管理（启动、接管、空闲回收、占用检测、崩溃恢复） | 约 1 周 |
| 记录转换（消息、工具摘要、轮次、图片、分页） | 约 1 周 |
| 审批和提问（含「以后都允许」、多端竞争） | 3–5 天 |
| 用量、计划、模型、权限模式、分支 | 3–5 天 |
| 协议能力声明和 App 适配 | 约 1 周 |
| 测试（假 SDK、假模型契约测试、端到端） | 约 1 周 |
| **合计（只做路线 A + B + C）** | **约 5–7 周** |
| 另加 Channels 增强（路线 D） | 1–2 周，而且受研究预览变化影响 |

这里没有算「抽象成通用后端接口」的额外成本。如果和 DSH 一起抽象，建议先把 Claude Code 当第二个实现写出来，再从两个实现里提炼接口。

## 10. 建议

1. **先做一个两三天的原型**，只验证路线 A 的主流程：插件托管一个会话，手机能发消息、看到回复、处理一次审批和一次提问。再决定是否投入。
2. 原型之前或同时，**决定第 7 节的条款问题**：只自用，还是要发布给别人。后者需要先确认认证方式。
3. 第一阶段只做 A + B + C；终端会话在手机上只读，并明确告诉用户原因。不碰路线 F、G（非公开接口）。
4. Channels 等它出了研究预览、自定义 channel 不再需要开发者开关时再评估。
5. 正式开始前按 `AGENTS.md` 写 ADR（推翻或补充 0005、0007，扩展 spec 范围），并在 `security.md` 里补充权限模式的边界。

## 11. 还没验证的问题

- 交互终端里，`PermissionRequest` 钩子和终端对话框同时存在时谁先谁后。
- Channels 能不能转发 `AskUserQuestion`；channel 能不能知道会话 id。
- SDK `resume` 一个**交互终端**正在开着的会话，是否和实验 4 一样静默分叉（实验只测了两个 SDK 进程）。
- `fake-llm.mjs` 能否驱动 Claude Code。
- Windows 上 SDK 子进程、路径编码（`~/.claude/projects/<编码后的 cwd>`）和 `claude agents --json` 的表现。
- 思考摘要（`'summarized'`）在订阅账号下能否拿到文字。
