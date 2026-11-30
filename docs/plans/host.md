# 线 B：独立常驻程序 host（ADR 0017）

> 状态：B1 已完成并合并；B2、B3 已完成，等真机验证（2026-11-30）。依据：[ADR 0017](../decisions/0017-standalone-host-multi-agent.md)、[Claude Code 的 ACP 实测](../research/claude-code-acp.md)、[Antigravity 的 ACP 实测](../research/antigravity-acp.md)、`protocol.md` 第 4 节「多个 agent」。

## 1. 目标和分步

手机能像操作 DSH 一样操作电脑上的 Claude Code 和 Antigravity：新建任务、看流式输出、处理审批和提问、停止、切换模型和权限模式、收通知。经局域网和中继都能用。

| 步骤 | 内容 | 验证 |
|---|---|---|
| **B1** | `host/` 程序 + 通用 ACP 适配器 + 外观层（core 的 `Backend`、`StreamHub`）；core 和 `protocol.md` 里「多个 agent」的电脑端部分 | 用假 ACP agent 的自动化测试；在开发机上用真实的 `claude-agent-acp` 和 `agy acp` 各跑一遍冒烟脚本 |
| B2 | 开机自启（systemd 用户服务、Windows 计划任务）、安装说明、兼容性检测（锁定 agent 版本）、Windows 上实测 | 用户在 Windows 上装好，手机配对 |
| B3 | App：按 `agents` 和 `capabilities` 显示功能、新建任务时选 agent、`choices`（以后都允许）、`readOnly`、`AGENT_*` 错误；DSH 插件补上 `agents` 和会话的 `agent` | App 测试 + 真机走一遍 |

**更正（2026-11-30）**：现有的 App 读 `/v1/info` 时要求有 `dsh` 字段，host 没有，所以**现有 App 连不上 host**，要等 B3。

这份方案只细化 B1，B2、B3 开始前各自再给方案。

## 2. 代码结构

```
host/                       # 新的 npm workspace，名字 @kite/host，和 plugin/ 平级
├── index.js                # 入口：读配置、组装 core 和适配器、管理生命周期（对照 plugin/index.js）
├── src/
│   ├── config.js           # host 的配置文件：端口、agent 列表（见第 3 节）
│   ├── paths.js            # 数据目录：Linux $XDG_DATA_HOME/kite-host（默认 ~/.local/share/kite-host），Windows %LOCALAPPDATA%\kite-host
│   ├── facade.js           # 实现 core 的 Backend：按会话找到所属 agent，转给对应适配器；工作区、能力、501
│   ├── hub.js              # 实现 core 的 StreamHub：hello 快照、会话摘要、attention、消息推送、session.idle（8 秒）
│   ├── workspaces.js       # host 自己维护的工作区列表（workspaces.json），供新建任务选目录
│   ├── transcript.js       # 每个会话的消息和轮次记录（追加写 JSONL），历史分页从这里读
│   └── acp/
│       ├── rpc.js          # JSON-RPC 2.0 over stdio：请求、通知、对方发来的请求，超时和进程退出处理
│       ├── process.js      # 启动 agent 进程（不经过 shell）、initialize、崩溃后的状态、空闲回收
│       ├── adapter.js      # 通用 ACP 适配器：一个 agent 一个实例，管理它的会话
│       ├── session.js      # 单个会话的状态机：轮次、排队、草稿、工具调用、attention
│       ├── mapping.js      # ACP → Kite 的纯函数：消息、工具、审批、提问表单、配置项、用量、计划
│       └── capabilities.js # 从 initialize 的结果和配置算出 /v1/info 的 capabilities
└── test/
    ├── fake-agent/         # 假 ACP agent（Node 脚本），按脚本回放各种场景，包括两种插话行为和崩溃
    ├── unit/
    └── smoke/              # 真实 agent 的冒烟脚本（花额度，手动跑，不进 CI）
```

core 的改动（不出现任何具体 agent）：

- `backend.js`：`Backend` 加可选参数——`models(actor, agent?)`、`permissionPresets(actor, agent?)`、`createSession` 的 `agent`；`BackendDescriptor.info()` 可以返回 `agents`。
- `routes.js`：`/v1/models`、`/v1/permission-presets` 读 `?agent=`（格式不对 `400`）；新增 `/v1/thinking-levels`、`/v1/sessions/{id}/thinking-level`（`Backend` 加两个方法，DSH 插件返回 `501 NOT_SUPPORTED`）；其他照旧，`NOT_SUPPORTED`、`SESSION_READ_ONLY`、`AGENT_*` 都是适配层抛 `FacadeError`，路由不用改。
- `BackendUnavailableError` 现在会让实时流断开（`1013`）；host 里单个 agent 不可用不能断开，所以 host 的 `StreamHub` 不抛它，改为对那个 agent 的请求返回 `503 AGENT_UNAVAILABLE`。
- `storage.js`、`pairing/devices.js` 里的「重启 DSH」改由调用方提供（core AGENTS.md 里记的已知例外）。
- DSH 插件行为不变，`check`、`contract`、`e2e` 照常要过。

## 3. 配置

`<数据目录>/config.json`，第一次启动时生成默认内容，用户手动改（配对页上不提供编辑，避免网页能改要启动的命令）：

```json
{
  "lanPort": 3192, "lanBind": "0.0.0.0", "adminPort": 3193, "openAdminOnFirstRun": true,
  "maxActiveSessions": 4, "idleMinutes": 15,
  "agents": [
    { "id": "claude-code", "name": "Claude Code", "command": "<node 的路径>", "args": ["<claude-agent-acp 的 dist/index.js>"],
      "env": { "CLAUDE_CODE_THINKING_DISPLAY": "summarized", "CLAUDE_CODE_EXECUTABLE": "<claude 的路径>" } },
    { "id": "antigravity", "name": "Antigravity", "command": "agy", "args": ["acp"],
      "planTool": { "name": "update_steps", "stepsField": "steps" } }
  ]
}
```

- 端口用 3192、3193，和 DSH 插件（3190、3191）错开，两者可以装在同一台电脑上。
- `command` 直接启动，不经过 shell（Windows 上 npm 的 `.cmd` 包装不能直接 spawn，所以 Claude Code 的适配器写 `node` + 脚本路径）。
- 配置非法、未知的键直接报错退出，不静默回退（和插件一样）。某个 agent 启动失败不影响其他 agent，它的请求返回 `503 AGENT_UNAVAILABLE`，配对页上显示原因。
- host 不读、不存任何 agent 的凭据。`env` 是用户自己写的，host 只传给子进程，不打日志。

## 4. 适配器的关键设计

**进程**：**一个 agent 一个进程**，托管它的所有会话，空闲会话用 `session/close` 释放。2026-11-30 实测：`agy acp` 和 `claude-agent-acp` 都能在一个进程里同时运行两个会话（并发发消息、其中一个审批、关掉一个后另一个继续），关掉的会话再发消息报「找不到会话」，要先 `session/resume`。Claude Code 两个会话一个进程约 550 MB（一个会话约 410 MB）。注意：Claude Code 的适配器发来的请求 `id` 可以是 `0`，判断请求和通知要看有没有 `id` 字段，不能看真假。另有 `maxActiveSessions`（同时运行的会话上限，超出时新任务返回 `503`，说明原因）和空闲回收。进程崩溃时：正在运行的轮次记为 `interrupted`，未处理的 attention 收起（`by: other`），下次操作这个会话时用 `session/resume` 重新打开。

**会话列表**：只列 host 自己建的会话（`sessions.json` 记下会话 id、agent、cwd、工作区、标题）。终端里的 `claude`、`agy` 会话不列，也就不会两个进程同时写一个会话（两份调研 4.2）。

**历史消息**：ACP 没有「读历史」接口，只有 `session/load` 回放（要几秒，还要起进程）。所以 host 把收到的内容**按 Kite 的消息结构（protocol 5.2）自己记下来**：每个会话一个 JSONL，`/v1/sessions/{id}/messages` 从这里分页。用户发的图片按内容的 SHA-256 存在数据目录里，供读图片接口用。

**轮次和排队**：
- 一次 `session/prompt` 是一轮；轮次进行中再发消息，**host 自己排队**，等这一轮结束后再发给 agent。这样两种 agent 行为一致（Antigravity 遇到第二条会让第一条请求提前返回，调研第 2 节）。
- 能力表里 `steer: false`。Claude Code 支持真正的插话，以后再按能力打开。
- `stopReason` → 轮次结果：`end_turn`、`max_tokens`、`max_turn_requests` → `completed`；`cancelled` → `stopped`（用户点的停止 `stoppedBy: user`）；`refusal` 和 JSON-RPC 错误 → `failed`（`error` 只写通用说明，不带 agent 原始信息）；进程退出 → `interrupted`。
- 轮次用量取 `prompt` 返回的 `usage`；会话累计用量 host 自己加；上下文占用取 `usage_update`。

**流式输出**：`agent_message_chunk`、`agent_thought_chunk` 拼成草稿（`draft:` 开头，约 0.1 秒推一次）；遇到工具调用或轮次结束时把草稿写成正式消息并带 `replaces`。工具调用：`title` → `summary`，`kind` 映射工具名（`execute` → `bash` 等），`rawInput` → `input`，`content` 里的文字 → `output`，截断规则和 DSH 插件相同（命令输出保留开头和末尾，复用插件的截断代码，挪进 core）。

**审批**：`session/request_permission` → attention `approval`。`choices` 按选项的 `kind`：有 `allow_once` 就有 `allow`，有 `allow_always` 就有 `allow-always`，有 `reject_once` 就有 `reject`（`reject_always` 不暴露）。回答时按选中的 `kind` 找回 `optionId`。停止时还没回答的审批回 `cancelled`，推 `attention.resolved`（`other`）。

**提问**：`elicitation/create`（`mode: form`）→ attention `question`。按 JSON Schema 解析，不按字段名：有 `oneOf` 的是单选，`type: array` 且 `items.anyOf` 的是多选，没有选项的字符串字段如果描述里指向某一题，作为那题的 `custom`。解析不了的表单（其他类型的字段、嵌套）回 `decline`，并在会话里显示一条说明，不让 agent 一直卡着。客户端能力声明里要带 `elicitation: { form: {} }`，否则 Claude Code 会禁用提问工具。

**模型和权限模式**：都从 `configOptions` 读（`category` 为 `model`、`mode`）。模型的 `provider` 固定为 agent 的 id。权限模式：**新建和打开会话后立即设成 `default`**，不继承用户本机设置（两份调研 4.1）；`bypassPermissions` 这类「全部放行」的模式在 `security.md` 写明边界之前不出现在列表里。思考强度：两个 agent 的 `configOptions` 里都是 `category: thought_level`（Claude Code 的 `effort`：`default`、`low` … `max`；Antigravity 的 `thought_level`：`low` … `xhigh`），按协议第 4 节「思考强度」提供（用户决定 B1 就做）。

**计划**：收到 ACP 的 `plan` 推送就用它；配置了 `planTool` 时，把那个工具调用的参数转成计划（Antigravity 的 `update_steps`），这个工具调用不在聊天里显示。`goal` 为 `null`。

**能力表**：`workspaces`、`directories` 为 `true`（host 自己的工作区列表）；`fork` B1 为 `false`（ACP 的 `session/fork` 只能整个会话分支，不能「从某一轮之前」）；`plan` 看有没有 `planTool` 或 agent 是否推过 `plan`；`usage`、`models`、`permissionPresets` 为 `true`；`thinkingLevels` 看 agent 有没有 `thought_level` 配置项；`images` 取 `promptCapabilities.image`；`steer` 为 `false`。

## 5. 安全

- 安全红线全部照旧，第 8 条扩展到 ACP：App 能触发的 ACP 调用只有上面列出的这些，不转发任何 ACP 原生消息，agent 原始的错误信息不进响应。
- agent 发来的 `fs/*`、`terminal/*` 请求一律拒绝（能力声明里也不声明），文件和命令都由 agent 自己做、受它自己的权限模式约束。
- 子进程的环境变量：继承 host 的环境 + 配置里的 `env`，不额外注入任何东西；不改写请求来源（Claude Code 调研第 7 节）。
- 工作区和目录浏览沿用 core 的 `directories.js`（ADR 0013 的限制）。
- `security.md` 加一节「host」：上面这些，以及 host 用运行它的系统账户的权限启动 agent。

## 6. 测试

- **单元测试**：`mapping.js` 的每个转换（含反向用例：表单里有不认识的字段 → `decline`；审批选项里没有 `allow_always` → 不出现 `allow-always`，App 送来 `allow-always` → `400`；`bypassPermissions` 不出现在列表里；agent 原始错误信息不出现在响应里）。
- **假 agent 的集成测试**：用 core 的测试客户端（按指纹固定证书）连 host，走完新建会话 → 流式输出 → 审批（允许、拒绝、停止时自动取消）→ 提问 → 排队发消息 → 停止 → 切换模型和权限模式 → 历史分页 → 进程崩溃后恢复 → 超过 `maxActiveSessions`。假 agent 分别模拟 Claude Code 和 Antigravity 的插话行为。
- **冒烟脚本**（`npm run smoke -- claude-code`）：开发机上用真实 agent 跑一遍主要流程，只在动手实现和升级 agent 版本时手动跑。
- CI：`host` 的 lint、typecheck、单元和集成测试加进现有的 Node 工作流（Linux、Windows）。

## 7. 已确认（2026-11-30）

1. 只列 host 自己建的会话，终端里的会话不列。
2. Claude Code 的 ACP 适配器（`@agentclientprotocol/claude-agent-acp`）写进 `host/package.json`，锁定版本。
3. 思考强度 B1 就做，先改了 `protocol.md`（第 4 节「思考强度」）。

## 8. 模型列表从哪来

ACP 只在 `session/new`、`session/load`、`session/resume` 的结果里给出 `configOptions`，没有单独的「列出模型」。host 把每个 agent 最近一次拿到的 `configOptions` 存进 `agents.json`，`/v1/models`、`/v1/permission-presets`、`/v1/thinking-levels` 从这里读；这个 agent 还从来没有建过会话时，列表为空、`default` 为 `null`（App 不显示选择入口，用 agent 的默认值）。不为了读列表专门建会话：两种 agent 都会把会话存进自己的历史。

## 9. B1 结果（2026-11-30）

代码在 `host/`（说明见 [`host/AGENTS.md`](../../host/AGENTS.md)），core 和 DSH 插件的配合改动：`?agent=`、思考强度两个接口（插件返回 501）、状态文件报错的提示由调用方提供、截断和图片校验挪进 `core/content/`、配对页的后端可以有多行。

- **测试**：core 153、plugin 202、host 30 个用例通过。host 的整体测试用假 ACP agent（模拟两种风格）走完：权限模式强制「每次询问」、流式草稿和替换、轮次和用量、审批（含拒绝后工具记为 rejected、`allow-always`、Antigravity 没有这一项）、提问、`update_steps` 计划、排队和停止、模型／权限模式／思考强度、501、去重、图片和分页、agent 崩溃后 interrupted 并重启再设权限模式、并发上限、重启 host 后会话和历史还在。
- **真实 agent 冒烟**（`npm run smoke`）：Antigravity（`agy` 1.5.20）和 Claude Code（适配器 0.113.0，用本机的 `claude` 2.1.332）全部通过：新建会话后权限模式是 `default`，换便宜的模型，简单回复，命令审批允许后文件确实创建，提问回答后 agent 复述了答案，停止长任务，用量和历史分页。冒烟产生的会话已从两个 agent 的历史里删掉。
- **实测发现**：Claude Code 的提问表单按约定把问题放在 `message`（多题时在字段的 `description`），字段的 `title` 是简短的标题；Antigravity 把问题放在 `title`，`message` 是固定的英文。默认按约定处理，Antigravity 在配置里写 `questionInTitle: true`。`/v1/info` 里 Claude Code 的 `version` 是适配器的版本（0.113.0），不是 Claude Code 的版本。
- **没做、留给后面**：`compatible` 目前一律为 `null`，版本范围和兼容性检测在 B2；开机自启、Windows 实测在 B2；App 按能力显示、选 agent、`allow-always`、思考强度的界面在 B3。会话的「插话」（`steer`）和「另开对话」（`fork`）B1 返回 501。
- **依赖的大小**：`@anthropic-ai/claude-agent-sdk` 按平台带一份 Claude Code 二进制（Linux 版解压后约 400 MB），`npm install` 会下载它。适配器默认用这份二进制；配置的 `env` 里写 `CLAUDE_CODE_EXECUTABLE` 可以改用本机装的 `claude`。

## 10. B2 方案：安装、开机自启、Windows

B3 要在手机上试，host 得先在你的电脑上跑起来，所以先做 B2。

**安装包**：和插件一样打成一个 npm 格式的安装包 `kite-host-<版本>.tgz`（`npm run pack`），里面带上 `@kite/core` 和 `ws`；Claude Code 的适配器作为普通依赖，安装时联网下载（带 Claude Code 二进制，约 400 MB）。安装：`npm install -g <安装包的完整路径>`，之后命令行里有 `kite-host`。需要 Node ≥ 20。

**命令**：
- `kite-host`：前台运行（现在的行为）。
- `kite-host service install | uninstall | status`：开机自启。
  - Linux：写 `~/.config/systemd/user/kite-host.service`，`systemctl --user enable --now`；提示用户如需未登录时也运行，执行 `loginctl enable-linger`（不自动执行）。
  - Windows：用计划任务「登录时运行」（`schtasks`，当前用户，不需要管理员），通过一个隐藏窗口的启动脚本运行，不弹黑框。
- `kite-host config`：打印配置文件和数据目录的位置，方便手动编辑。
- 后台运行时日志写到数据目录的 `kite-host.log`（超过 5 MB 时轮换一份），不含 token、配对码、agent 的输出。

**兼容性**：`host/src/versions.js` 写明支持的 `agy` 和 Claude Code 适配器的版本范围，`/v1/info` 的 `compatible` 按它给出（读不到版本时 `null`），配对页上不在范围内时显示提示。适配器的版本锁在 package.json，`agy` 由用户自己升级，所以主要防的是 `agy` 升级后不兼容。

**Windows**：CI 的 Windows runner 已经跑 host 的整体测试（假 agent）。B2 再在 CI 上加一项：用打出来的安装包 `npm install -g`、`kite-host` 启动、`/v1/info` 正常、`service install/uninstall`（Windows 计划任务和 Linux 的单元文件生成，Linux 上不真的 enable）。真实的 `agy`、Claude Code 在 Windows 上要你来试，清单写在 `plans/host-device-verification.md`（安装 → 配对页 → 冒烟脚本 → 开机自启）。

## 11. B3 方案：App 接 host

**协议层（`data/api/`）**
- `PluginInfo.dsh` 改成可选；读 `agents`，没有时按协议合成 `{ id: dsh, name: DeepSeek Harness, 能力全有、thinkingLevels 除外 }`。
- 会话摘要加 `agent`、`thinkingLevel`、`readOnly`；审批加 `choices`；回答审批改成 `decision` 三选一（现在是 `allow: Boolean`）。
- `models`、`permissionPresets` 带 `?agent=`；新增 `thinkingLevels`、`setThinkingLevel`；`createSession` 带 `agent`。
- 错误码加 `AGENT_UNAVAILABLE`、`AGENT_ERROR`、`AGENT_INCOMPATIBLE`、`NOT_SUPPORTED`、`SESSION_READ_ONLY`，和 `DSH_*` 一样处理，提示改成不写死 DSH。
- `DSH_INCOMPATIBLE` 那套「版本不兼容」的判断扩展到每个 agent：某个 agent 不兼容只影响它，不让整台电脑离线。

**界面**（按 `docs/design/ui-redesign/` 的风格，需要你确认的放在第 12 节）
- 新建任务：电脑有多个 agent 时，在输入框上方选 agent，记住每台电脑上次选的。
- 首页卡片、会话页顶栏：电脑有多个 agent 时显示 agent 名。
- 会话页：按能力隐藏入口——没有 `fork` 不显示「从这里另开对话」，没有 `plan` 不显示计划条，没有 `usage` 不显示用量；没有 `steer` 时运行中发的消息走排队（现在一律插话，host 会回 501），气泡写「排队中」。
- 输入框下面「模型 · 审批方式」后面加「思考强度」（有这项能力时）。
- 审批：`choices` 里有 `allow-always` 时多一个「以后都允许」。
- 只读会话：输入框换成一行说明（`readOnly.reason`）。
- 文字里写死「DSH」「插件」的地方改成通用的说法（电脑、agent），DSH 插件连接时仍然写 DeepSeek Harness。

**DSH 插件**：`/v1/info` 加 `agents: [{ id: dsh, … }]`（能力里 `thinkingLevels: false`），会话摘要加 `agent: dsh`。两端都做完后去掉 `protocol.md` 里的「待实现」。

**测试**：JVM 测试覆盖新字段的解析（旧插件、DSH 插件、host 三种 `/v1/info`）、按能力隐藏、排队和插话的选择、审批三选一；界面测试覆盖选 agent、思考强度、「以后都允许」；`devServerTest` 照跑；新增一项对 host（假 agent）的集成测试，和 `devServerTest` 同样的方式。真机上连你电脑的 host 走一遍。

## 12. 需要你决定的

已确认（2026-11-30）：
1. 选 agent：新建任务的输入框上方一排按钮，记住每台电脑上次选的。
2. 「以后都允许」：点了先确认一次（「以后同类操作不再询问，确定吗？」），「允许」「拒绝」不变。
3. 思考强度：输入框下面第三项，「模型 · 审批方式 · 思考强度」。

顺序：先 B2（host 能装到你的电脑上），再 B3。

## 13. B2、B3 结果（2026-11-30）

**B2**（PR #11）：安装包 `kite-host-0.1.0.tgz`、`kite-host service install|uninstall|status`、后台日志和进程号文件、agy 和 Claude Code 适配器的版本范围。CI 在 Linux 和 Windows 上真的 `npm install -g` 安装包（含下载 Claude Code 适配器）、用默认配置启动、读 `/v1/info`，都通过。Windows 计划任务的「登录时运行」在普通账户下常常没有权限，改用「启动」文件夹放一个隐藏窗口的启动脚本（见 `src/service.js`）。

**B3**：
- App：`/v1/info` 的 `dsh` 可以没有，读 `agents` 和能力表（旧电脑端合成为只有 DSH）；会话摘要的 `agent`、`thinkingLevel`、`readOnly`；审批的 `choices` 和「以后都允许」（点了先确认）；`?agent=` 和思考强度；新错误码。界面：新建任务上方选 agent（记住每台电脑上次选的，换 agent 时重新读模型和审批方式）；首页卡片和会话页顶栏在有多个 agent 时写 agent 名；输入框下面第三项「思考强度」；没有 `fork`、`plan` 能力时不显示另开对话和计划条；agent 不能插话时运行中发的消息走排队；只读会话把输入框换成一行说明；host 的权限模式有中文名（每次询问、改文件不问、自动判断、先做计划）；提示文字里写死的「插件」「DSH」改成通用说法。
- DSH 插件：`/v1/info` 加 `agents`（只有 dsh，没有思考强度），会话摘要加 `agent: dsh`。`protocol.md` 去掉了「待实现」。
- 测试：App 的 `test`（新增 `MultiAgentApiTest`，三种 `/v1/info`、新字段、请求格式；新任务选 agent；会话页排队和按 agent 读列表）、`lint ktlintCheck`、`assembleDebug`、`devServerTest` 通过；插件 202 个用例和真实 DSH 的 contract（33/33）、e2e 通过。新增的界面测试（「以后都允许」的确认）编译通过，**还没在真机上跑**（这次手机没连着）。
- 真机验证：`plans/host-device-verification.md`。
