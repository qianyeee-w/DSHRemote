# Happy 功能分析

> 状态：调研记录（2026-11-24）。依据：`slopus/happy` 主分支 `7b5683b`（2026-11-22）的文档和源码、`slopus/happy-agent` 的 README。**没有安装试用**。只看了与远程操控相关的部分（CLI 的 Claude 接入、审批、配对、推送、Android 端说明），其余部分没细读。

## 1. 项目概况

| 项 | 情况 |
|---|---|
| 规模 | `slopus/happy` 约 24.8k 星，1,141 个未关闭的 issue，MIT 许可，最近一次推送 2026-11-22 |
| 商店评分 | App Store 4.9（1,000+ 条评价），Google Play 5.0（3.1k+ 条评价）（README 徽章） |
| 仓库组成 | `happy`：手机 App（iOS、Android、网页）、原版 CLI、中转服务器；`happy-desktop`：桌面 App；`happy-agent`：Happy 自己的 agent 运行时（40 星，很新） |
| 客户端技术 | **原生**：Android 是 Kotlin（`app/src/main` 下 833 个文件、约 18 万行），iOS 是 Swift。早先的 React Native App 已经删除 |
| 服务器 | `happy-server`（TypeScript）和正在替换它的 `happy-server-rs`（Rust）；依赖 Postgres、Redis、S3 兼容存储；可以自建 |
| 官方托管 | CLI 默认连 `https://api.cluster-fluster.com`，网页端 `https://app.happy.engineering` |

**产品正在转型**。README 现在把重点放在桌面 App + Happy Agent 上：「原版 CLI 包装 Claude Code 和 Codex……多模型和团队请改用桌面 App 和 Happy Harness」。下面分两代来看。

## 2. 第一代：原版 CLI（`happy claude` / `happy codex`）

### 2.1 怎么接管 Claude Code

源码：`packages/happy-cli/src/claude/loop.ts`、`claudeLocalLauncher.ts`、`claudeRemoteLauncher.ts`。

整个会话在「本地」和「远程」两种模式之间循环：

| | 本地模式（默认） | 远程模式 |
|---|---|---|
| 谁在跑 Claude | `happy` 把**原生的 `claude` 终端界面**作为子进程启动 | `happy` 用**官方 Agent SDK**（`@anthropic-ai/claude-agent-sdk` 的 `query()`）驱动 `claude`，用 `--resume` 接着同一个会话 |
| 终端里显示什么 | 普通的 Claude Code 界面 | Happy 自己的「远程控制中」界面（Ink），按**两下空格**或 **Ctrl-T** 切回本地 |
| 手机怎么拿到消息 | 装一个 `SessionStart` 钩子拿到会话 id，然后**持续读会话记录 JSONL 文件**（`sessionScanner`，按 uuid 去重），转发给手机 | 直接转发 SDK 的消息流，不读文件 |
| 审批 | 在终端里处理。**手机看不到，也批不了**（本地模式没有装审批钩子） | 走 SDK 的 `canUseTool`，转给手机 |

**切换规则**：
- 本地 → 远程：手机发来一条消息、点了「切换」，或者点了「中止」，CLI 就**终止终端里的 `claude` 进程**（中止时这一轮记为 `cancelled`），然后用 SDK 恢复同一个会话、处理手机发来的消息；
- 远程 → 本地：在终端里按两下空格或 Ctrl-T，CLI 停掉 SDK 进程，用 `--resume` 重新打开原生终端界面。

**这就是我们 Claude Code 调研里那个「会话分叉」问题的答案**：同一时刻只有一个进程在写会话，手机一说话就把终端的进程杀掉，所以永远不会分叉。代价是：
- 用户必须用 `happy claude` 而不是 `claude` 启动；直接用 `claude` 开的会话 Happy 管不了；
- 手机接管时，终端里正在进行的那一轮会被打断；
- 终端模式下等审批时，手机上没有任何提示，想处理只能先接管，而接管会打断这一轮。

### 2.2 审批和提问（远程模式）

源码：`claude/utils/permissionHandler.ts`、`api/types.ts`。

- 审批的结果有四种：`approved`（允许）、`approved_for_session`（本会话内一直允许）、`denied`（拒绝）、`abort`（中止整轮）。App 回答时还可以带上 `allowTools`（以后自动放行的工具）和要切换的权限模式；
- 待处理的审批写在会话的 `agentState.requests` 里，处理完挪到 `completedRequests`；这些状态都端到端加密后同步给所有设备；
- `AskUserQuestion` 在任何模式下都**不会**被自动批准，必须由用户回答；`ExitPlanMode`（退出计划模式）也必须人工批准，批准时可以顺便切换权限模式；
- 权限模式有七种：`default`、`acceptEdits`、`bypassPermissions`、`plan`，加上 Codex 风格的 `read-only`、`safe-yolo`、`yolo`，在交给 Claude SDK 时换算成前四种。手机每发一条消息都可以带上权限模式。

### 2.3 Codex

源码在 `packages/happy-cli/src/codex/`，用的是 **Codex 官方的 app-server**（`codexAppServerClient.ts`），另外有一个 MCP stdio 桥。

### 2.4 守护进程

- 后台常驻，负责「让这台电脑在线」和在后台跑会话；
- 只监听本机 `127.0.0.1`，提供 `/list`、`/spawn-session`、`/stop-session` 等接口；
- 手机可以经服务器发 RPC，让守护进程**在电脑上新开一个会话**；
- 每台电脑在服务器上登记为一个 machine（主机名、平台、CLI 版本等，加密存储）。

### 2.5 账号、配对、加密

- **没有用户名密码**。账号就是一对 NaCl 密钥：客户端对挑战签名，服务器按公钥建账号并发 JWT。GitHub 登录是可选的附加项；
- **配对**：电脑运行 `happy` 时生成一对临时密钥，显示二维码 `happy://terminal?<临时公钥>`。手机扫码后，把账号密钥用这个临时公钥加密，经服务器交给电脑；
- **加密**：会话元数据、agent 状态、消息、电脑信息、附件都在客户端用 AES-256-GCM 加密（每个会话或每台电脑一把数据密钥，用 NaCl box 包装）。服务器只能看到 id、标签、版本号、时间戳；
- **不加密的地方**：
  - 推送通知经 Expo 的推送服务发出，**标题和正文是明文**：标题是固定文字（「It's ready!」「Permission request」「Clarification needed」），**正文是会话标题**。也就是说，会话标题会经过 Expo、Google 或 Apple 的推送服务器；
  - 服务器上保存的 GitHub token 和用户填的 AI 厂商 key 只是「服务器端静态加密」，不是端到端加密。

### 2.6 传输

所有流量都经过 Happy 服务器（Socket.IO + HTTP）。手机和电脑**不直接连接**。可以自建服务器（`HAPPY_SERVER_URL`）。

## 3. 第二代：桌面 App + Happy Agent

- **Happy Agent** 是一个独立的 agent 运行时（基于 Pi），自己实现了 Claude Code、Codex、Grok Build 风格的提示词和工具，**直接使用本机已经登录的 Claude、Codex、Grok 订阅凭据**；也可以把整个循环交给 Claude Code / Codex 本身，或者任何 ACP agent；
- 所有客户端（桌面、手机）连的是同一个守护进程，「手机消息和其他客户端的消息进入同一个会话、同一个权限边界，**没有单独的本地 / 远程模式**」。也就是说，他们用「自己做 agent 运行时」彻底绕开了第一代的模式切换；
- **手机直连电脑**（`happy://direct?` 配对，iOS 文档 `DIRECT-ACCOUNTS.md`）：
  - 配对用 X25519 先承诺后揭示，两边屏幕上各显示四个表情符号让用户比对，最后校验守护进程的 MAC；二维码里的电脑名标为「未验证」；
  - 传输走他们自己的「Tailcat」：类似 Tailscale 的 WireGuard 隧道，能直连就直连，连不上就经 DERP 中继转发；也支持电脑有公网 HTTPS 地址时直接用 HTTPS；
  - 设备凭据存在 Keychain，401/403 时标记为已吊销，不再重试；
- 手机 App 同时支持两种账号：「Happy CLI」（第一代的中转账号）和「Happy Agent」（第二代的直连）。

**条款风险**：Happy Agent 是第三方 agent 运行时，却直接使用 Claude 订阅凭据。我们在 `claude-code-adapter.md` 第 7 节引用过 Anthropic 的条款（「不允许第三方开发者在产品中提供 claude.ai 登录或额度」「不得代表用户经由订阅凭据转发请求」）。Happy 的 README 写的是「不增加账号或订阅、不汇集或转售额度、厂商的条款和限额照常有效」。**是否合规不在本文判断范围内**，只说明这里存在明显的解释空间。

## 4. 功能清单

| 功能 | Happy | DSHRemote 现状 |
|---|---|---|
| 会话列表、聊天、工具调用折叠 | ✓ | ✓ |
| 审批 | ✓（允许 / 本会话一直允许 / 拒绝 / 中止，可附带工具白名单） | ✓（允许 / 拒绝，DSH 只支持这两种） |
| 提问 | ✓ | ✓ |
| 计划模式的批准 | ✓ | — |
| 切换权限模式、模型 | ✓（每条消息可带） | ✓ |
| 停止当前任务 | ✓ | ✓ |
| 推送通知 | ✓（经 Expo/FCM/APNs，标题明文） | 只有前台服务的本地通知（不用云推送，v1 刻意不做） |
| 图片附件 | ✓（加密） | 进行中（C2） |
| 从手机在电脑上新建会话 | ✓（经守护进程） | ✓（插件就在 DSH 里，天然支持） |
| 多台电脑 | ✓ | 多台电脑分别配对 |
| 多人协作（邀请别人进同一个会话） | ✓ | — |
| 语音 | 有（ElevenLabs，中转会话里目前关掉了，付费） | — |
| 多 agent | Claude Code、Codex、Grok、Gemini、OpenCode、ACP | 只有 DSH |
| 终端里的会话能否在手机上继续 | 只限 `happy claude` 启动的；手机接管会打断终端 | DSH Desktop 和手机共享同一个运行中的会话，**不需要切换** |
| 不经第三方服务器 | 第一代：否（必须经服务器，可自建）；第二代：直连优先，连不上经 DERP 中继 | ✓（只走局域网） |
| 证书 / 身份校验 | 第一代：信任服务器 TLS，内容端到端加密；第二代：X25519 + 表情比对 + MAC | TLS + 证书公钥固定（扫码拿指纹，手动输入时另有校验） |

## 5. 对 DSHRemote 的启发

1. **会话接管的思路可以直接借鉴**。如果以后做 Claude Code，「包装命令 + 本地 / 远程模式切换」是经过大规模使用验证的做法。我们的 Claude Code 调研实测到的分叉问题，Happy 就是靠「同一时刻只有一个进程」解决的。但也要看到，Happy 自己已经认为这种切换体验不够好，第二代改成了自己做 agent 运行时。
2. **DSH 场景下我们反而更好**。DSH 本身就是「一个守护进程、多个客户端、同一个权限边界」的架构，这正是 Happy 第二代花大力气重新造出来的东西。DSHRemote 以 owner 身份接入 Remote API，天然就有 Happy 第二代的体验，不用切换模式。
3. **值得参考的细节**：
   - 审批多一个「本会话一直允许」（要看 DSH 有没有对应能力，现在没有）；
   - 计划模式的批准做成专门的卡片；
   - 待处理事项用「请求 / 已完成请求」两张表同步，处理结果带原因；
   - 第二代配对用表情符号比对来防中间人，可以作为我们「手动输入、拿不到指纹」场景（`protocol.md` 2.3）的参考；
   - 推送正文里放会话标题，会经第三方推送服务泄露。如果我们以后做云推送（roadmap P3），推送内容应该只放不含信息的提示，或者端到端加密。
4. **不要和 Happy 拼功能面**。它有原生双端、约 18 万行 Android 代码、多 agent、语音、多人协作，团队和用户规模都远超我们。DSHRemote 的位置应该是「DSH 最深的集成 + 只走局域网 + 最严的证书校验」。
5. **如果只是想用手机操控 Claude Code / Codex**，直接用 Happy（或自托管的 HAPI）比自己做划算得多。需要接受的是：第一代要经过一台服务器（可以自建），推送标题会经过第三方。

## 6. 局限

- 只看了 Claude 相关的 CLI 源码，没看 Codex 接入的细节、服务器实现和 App 的大部分界面；
- Happy Agent 的源码没有读，只读了 README 和 iOS 端的直连说明；Tailcat 的中继由谁运营没有核实；
- 推送正文是会话标题，这是从 CLI 代码读出来的；App 端或服务器端会不会再处理没有核实；
- 星标数、评分来自 GitHub API 和 README 徽章，时间是 2026-11-24。
