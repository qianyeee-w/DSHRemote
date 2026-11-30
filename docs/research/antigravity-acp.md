# Antigravity 经 `agy acp` 接入：实测记录

> 状态：调研记录（2026-11-30）。为 [ADR 0017](../decisions/0017-standalone-host-multi-agent.md)「Antigravity 用通用 ACP 适配器 + `agy acp`」做的实测，和 [Claude Code 的实测](claude-code-acp.md) 用同一个探测脚本、同样的步骤。**不是实现**，没有改任何代码。
>
> 结论先行：**ACP 这条路够用**。聊天、思考过程、工具调用、审批、提问、停止、排队插话、模型、思考强度、权限模式、用量、标题、列出和恢复会话都能拿到。没有的是**对话分支**（`session/fork` 不存在）、审批的「以后都允许」、额度。**计划**不走 ACP 的 `plan` 推送，而是一个叫 `update_steps` 的工具调用，要在适配器里按配置识别。

## 1. 环境和方法

| 项 | 值 |
|---|---|
| agent | `agy` 1.5.19，`agy acp`（`agentInfo.name`：Antigravity ACP Server），ACP 协议 v1 |
| 登录 | 本机 `agy` 已登录的 Google 账号（`_meta.antigravity.tier`：Google AI Pro）。`authMethods` 列出四种登录方式，但已登录时不用调 `authenticate` |
| 模型 | 默认 `gemini-4-neon`，思考强度 `high` |
| 客户端 | 探测脚本（不依赖第三方包），能力声明 `elicitation: { form: {} }`、不提供 `fs` 和 `terminal`。脚本和原始记录在会话临时目录，没有提交；实测产生的两个会话已用 `agy conversations clean` 删掉 |

## 2. 能力对照

`initialize` 返回：`loadSession`；`sessionCapabilities` 有 `list`、`resume`、`load`、`close`、`additionalDirectories`（**没有 `fork`**）；`promptCapabilities` 有 `image`、`embeddedContext`；`auth.logout`。

| Kite 需要的功能 | ACP 里怎么拿到 | 实测 |
|---|---|---|
| 新建会话 | `session/new { cwd, mcpServers: [] }` | ✓ 20 ms |
| 列出会话 | `session/list`：`sessionId`、`cwd`、`title`、`updatedAt` | ✓ 进程里第一次调用 6.5 秒，之后 0 ms。和 `agy conversations list` 是同一份记录，**终端里 `agy` 的会话也在里面**，见 4.2 |
| 打开历史会话 | `session/load` 回放全部历史（`user_message_chunk`、`agent_message_chunk`、`agent_thought_chunk`、`tool_call`） | ✓ 新进程打开 8.4 秒 |
| 接着对话 | `session/resume` 后 `session/prompt` | ✓ 模型记得之前的文件 |
| 发消息、逐字输出 | `session/prompt`，`agent_message_chunk` 推送，返回 `stopReason` 和 `usage`（输入、输出、缓存读、思考 token） | ✓ |
| 运行中插话 | 轮次进行时再发 `session/prompt` | ✓ 但是**排队**，不是插话：第二条一到，**第一条的请求立刻返回 `end_turn`**（这时第一轮还在输出），第一轮输出完才处理第二条，最后由第二条的请求返回。host 不能把「请求返回」当成「这一轮结束」 |
| 停止 | `session/cancel` | ✓ 立即返回 `stopReason: cancelled` |
| 工具调用 | `tool_call` / `tool_call_update`：`title`（命令原文）、`kind`、`status`、`rawInput`，另有非标准的 `name`（`run_command`、`write_file` 等）和 `args` | ✓ |
| **审批** | `session/request_permission`，选项只有 `allow`（`allow_once`）和 `deny`（`reject_once`） | ✓ 挂 20 秒再回答没有超时；拒绝后 `rm` 没有执行。**没有「以后都允许」** |
| **提问** | `ask_question` 工具走 `elicitation/create`（`mode: form`）：每题一个 `q<n>`（`oneOf` 选项），加一个自由填写的 `q<n>_other` | ✓ 和 Claude Code 同一种表单，只是字段名不同（Claude 是 `question_<n>`、`question_<n>_custom`）。适配器要按 schema 解析，不按字段名 |
| 模型、思考强度、权限模式 | `configOptions`：`model`（11 个，含 Claude 和 GPT-OSS）、`thought_level`（`low`／`medium`／`high`／`xhigh`）、`mode`（`default`、`accept-edits`、`auto`、`plan`），用 `session/set_config_option` 切换。另有旧式的 `models`（模型和强度合并成 27 项）和 `modes` | ✓ |
| 用量、上下文 | `usage_update { used, size }`（上下文 1 M） | ✓ **没有额度信息** |
| 会话标题 | `session_info_update { title }` | ✓ |
| 思考过程 | `agent_thought_chunk` | ✓ 不用设环境变量；每轮一整段，不是逐字 |
| 计划 | 没有 ACP 的 `plan` 推送；模型调用 `update_steps` 工具，`rawInput.steps` 是 `[{ status: pending/in_progress/done, title }]` | ✓ 能拿到，见 5.2 |
| 对话分支 | `session/fork` 返回 `Method not found` | ✗ |
| 斜杠命令 | `available_commands_update`（`goal`、`compact`、`schedule`、`plan` 等） | Kite 不用 |
| 图片 | `promptCapabilities.image` | 未测 |

## 3. 和 Claude Code（ACP）的差别

| | Claude Code | Antigravity |
|---|---|---|
| 对话分支 | ✓ | ✗ |
| 审批「以后都允许」 | ✓ | ✗ |
| 额度 | ✓（5 小时、7 天） | ✗ |
| 计划 | ACP `plan`（本机版本拿不到） | `update_steps` 工具调用 |
| 插话 | 两个请求各自正常结束 | 排队，第一个请求提前返回 |
| 思考过程 | 要设 `CLAUDE_CODE_THINKING_DISPLAY=summarized` | 默认就有 |
| 默认权限模式 | 继承本机设置（实测是 `auto`） | `default`（本机没改过设置） |
| 进程内存 | 约 400 MB | 约 230 MB |

## 4. host 必须处理的坑

### 4.1 权限模式也要显式设置

这次新会话是 `default`，但模式说明写的是「per your permission settings」，用户改了 `agy` 的设置后可能不同。和 Claude Code 一样：**新建或打开会话后显式设成 `default`**。

### 4.2 `session/list` 包含终端里的会话

`session/list` 和 `agy conversations list` 是同一份记录，终端里 `agy -p` 跑完的会话也会出现。两个进程同时打开同一个会话并各发一条消息，两边都正常返回，没有报错（和 Claude Code 一样，有悄悄丢历史的风险）。`agy conversations list` 有 `STATUS` 一列（这次都是 `idle`），能不能用来判断会话正被别的进程使用还没验证。host 的做法和 Claude Code 相同：自己托管的会话自己记住，不开第二个；终端里的会话默认只读。

### 4.3 排队插话的轮次边界

见第 2 节「运行中插话」。轮次结束要以「最后一个排队的请求返回」为准。

## 5. 对 Kite 的建议

1. Antigravity 用通用 ACP 适配器即可，和 Claude Code 共用一套代码；差别都能用能力声明表达：`branch: false`、`allowAlways: false`、`quota: false`。
2. 计划：在 agent 配置里加一个可选的「计划工具」映射（`planTool: { name: 'update_steps', stepsField: 'steps' }`），适配器把这个工具调用转成 Kite 的计划，不在聊天里显示成普通工具调用。不为每个 agent 写特例代码。
3. 提问按 JSON Schema 表单解析（`oneOf`／`anyOf` 是选项，`type: string` 且没有选项的是自由填写）。
4. 和 Claude Code 一样锁定 `agy` 版本，纳入兼容性检测。

## 6. 还没验证的问题

- 图片附件。
- `agy conversations list` 的 `STATUS` 能否识别别的进程正在用的会话。
- 一个 `agy acp` 进程同时托管多个会话。
- Windows 上的表现。
