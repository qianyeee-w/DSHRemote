# 同类项目调研：手机远程操控编程 agent

> 状态：调研记录（2026-11-24）。依据是各项目的 README 和文档，**没有读代码、没有实际安装试用**。星标数只在页面上能看到时才写。部分页面只读到了模型摘要，相关结论可信度更低。

## 1. 大家用的五种做法

| 做法 | 代表 | 原理 | 优点 | 缺点 |
|---|---|---|---|---|
| **1. 远程终端** | SSH / Mosh + tmux + Tailscale + Termius / Termux（大量博客教程） | 手机直接登录电脑的终端，tmux 让会话断线不丢 | 零开发、支持任何 agent、看的就是同一个会话 | 手机上操作终端很难用；没有通知 |
| **1b. 钩子推通知 / 审批** | [claude-remote-approver](https://github.com/yuuichieguchi/claude-remote-approver)、[claude-ntfy-hook](https://adrian-gomez.github.io/claude-ntfy-hook/)、[claude-push](https://github.com/coa00/claude-push) | Claude Code 的 `PermissionRequest` 钩子把审批发到 ntfy，手机通知上点「允许 / 总是允许 / 拒绝」 | 几十行脚本，常和做法 1 搭配 | 只有审批和通知；ntfy 主题名就是密钥 |
| **2. 包装终端（PTY / 复用器）** | [MobileCLI](https://github.com/MobileCLI/mobilecli)、[Collie](https://github.com/AltanS/collie) | 用 `mobilecli claude` 启动，或者在 tmux/herdr 里跑；解析屏幕输出识别「等待审批」「提问」，手机发按键 | 不依赖任何 agent 的接口，电脑和手机共享同一个运行中的会话 | 靠解析屏幕，agent 改界面就坏；本质是远程 shell |
| **3. 包装命令 + 结构化协议** | [Happy](https://github.com/slopus/happy)、[HAPI](https://github.com/tiann/hapi)、[CC Pocket](https://github.com/K9i-0/ccpocket)、[T3 Code](https://github.com/pingdotgg/t3code)、[Clawdex](https://github.com/Mohit-Patil/clawdex-mobile) | 用户改用 `happy claude`、`hapi claude` 启动 agent，工具**自己持有 agent 进程**，用 stream-json / SDK / app-server / ACP 驱动，再把结构化消息发给手机 | 体验最好：聊天界面、审批、提问、通知、多台电脑、多种 agent | 必须从它的命令启动，普通终端里开的会话管不了 |
| **4. 基于 `~/.claude` 的网页界面** | [CloudCLI / claudecodeui](https://github.com/siteboon/claudecodeui) | 自托管网页，读写 `~/.claude` 下的会话，手机用浏览器访问 | 能看到所有历史会话 | 更像网页版 IDE；README 没说怎么处理终端正在用的会话 |
| **5. 官方方案** | Claude Code Remote Control | 官方 App 经 Anthropic 服务器中转 | 官方维护，不用装东西 | 经过云端，需要订阅，只支持 Claude |

**做法 3 是怎么解决「终端会话和手机抢同一个会话」的**（我们上一份调研里最大的问题）：让用户**从工具的命令启动 agent**，进程归工具所有。HAPI 的说明最清楚：`hapi claude` 在电脑上显示原生终端界面（本地模式）；手机发消息后切到远程模式，用 stream-json 驱动 `claude`；在终端里继续打字（或按两下空格）就切回本地。同一时刻只有一边在驱动，所以不会分叉。代价是用户得改掉直接输入 `claude` 的习惯。

## 2. 多 agent 的成熟项目

| 项目 | 支持的 agent | 怎么连到手机 | 安全 | 客户端 | 许可 / 规模 |
|---|---|---|---|---|---|
| **Happy** | Claude Code、Codex、Gemini、OpenCode、ACP 系列等 | **云端中转**（happy-server，可以自建），Socket.IO | 端到端加密（AES-256-GCM，每个会话一把密钥），服务器只存密文 | iOS、Android、网页、桌面 | MIT，约 24.8k 星 |
| **HAPI** | Claude Code、Codex、Cursor、OpenCode、Kimi、Copilot、**DeepSeek Harness** 等 | 自托管 hub（SQLite）；局域网、Tailscale、Cloudflare Tunnel，或自带的 WireGuard 中转 | hub 签发 token，扫码配对，原生 App 要求 HTTPS；数据明文存储（靠系统保护） | Android 8+、iOS、PWA、Telegram 小程序；原生 App 收费 | AGPL-3.0，约 5.4k 星。自称「本地优先的 Happy 替代品」 |
| **CC Pocket** | Codex、Claude | 本机 bridge（`npx @ccpocket/bridge`），局域网或 Tailscale 上的 `ws://` | README 没写 TLS 和证书固定；Claude 默认用 API key，用订阅登录要显式开启 | iOS、Android（Google Play）、macOS | MIT |
| **T3 Code** | Claude Code、Codex、Cursor、OpenCode、任意 ACP agent | 本机服务器，局域网、Tailscale 或 T3 Connect | README 没写 | 桌面、网页、iOS、Android | MIT |
| **MobileCLI** | 任意命令行工具（PTY） | 局域网 WebSocket、Tailscale | 扫码配对 + 一次性 token + 挑战应答；没有内置 TLS | iOS；Android 开发中 | 守护进程 MIT，App 收费 |
| **Collie** | 复用器里的 Claude Code、Codex 等 | `tailscale serve` | 明确说是远程 shell，单用户；默认带遥测 | PWA | MIT，约 1.7k 星 |

值得注意：
- **HAPI 已经支持 DSH**。它通过 DSH 自带的 ACP 模式接入（`dsh --profile acp`，DSH 0.2.0 起自带），文档写明「DSH 会话只能远程使用」，而且 ACP 服务「不提供 MCP 注入，也没有实时的工具和推理过程」。也就是说，它拿不到和 DSH Desktop 共享的运行中会话，工具调用和思考过程也看不到；这两点 DSHRemote 用官方 Remote API 都能做到。
- CC Pocket 对 Claude 默认用 API key，用订阅登录要显式打开（`BRIDGE_ALLOW_CLAUDE_OAUTH=1`），跟我们上一份调研里的条款判断一致。

## 3. 专门给 DSH 做的远程项目

| 项目 | 形式 | 怎么接 DSH | 传输和安全 | 客户端 | 许可 / 版本 |
|---|---|---|---|---|---|
| [DSH Mobile](https://github.com/saya-ch/dsh-mobile) | DSH 插件 + Android 原生壳（WebView） | 反向代理 DSH 自己的网页界面，套手机布局 | 局域网 HTTPS（私有 CA，Android App 固定这个 CA）；可选 Tailscale Funnel、cpolar、cloudflared 等公网隧道；设备 token 存 Keystore | Android、iOS PWA | Apache-2.0，插件 0.8.15 |
| [DSH Pocket](https://github.com/shaobeichen/dsh-pocket) | DSH 插件 | 反向代理整个 DSH 网页界面 | 局域网 PIN（可以关掉），公网走 cloudflared；README 没写局域网是否有 TLS | 手机浏览器 | 许可证标注前后矛盾（MIT / GPL-2.0） |
| [dsh-coding-remote-kit](https://github.com/lninghaha/dsh-coding-remote-kit) | DSH 插件 | 单独的数据端口，只开放一小组 RPC（白名单） | 配对时固定电脑的 X25519 公钥，之后端到端加密，token 只存哈希；**README 自己承认第一次在局域网加载页面可能被中间人攻击** | 浏览器；原生 App 未开始 | MIT，0.7.2 |
| [DSH Desktop](https://github.com/chokwinlee/deepseek-harness-desktop) | 独立桌面应用 + iOS / Android 原生伴侣 App | 本机 `dsh web`，伴侣 App 走桌面端的局域网代理 | **局域网模式「有认证但不加密」**；远程推荐 Tailscale Serve | Android（APK）、iOS（TestFlight） | MIT，0.5.0 |
| [MobileVC](https://github.com/JayCRL/MobileVC) | DSH 插件 + PWA | 用 DSH 插件的内部能力（sessionController 等） | 只在本机 HTTP 监听，**自己没有登录**，要用户在前面套带认证的 HTTPS 反向代理 | PWA | MIT，0.1.0 |

另外搜索结果里还有 DSH Live（iPhone 审批）、dsh-full-remote（反向代理，**关掉了 DSH 自己的信任检查**，换成自己的访问控制）、DSH Go 等，没有细看。

## 4. 对 DSHRemote 的含义

1. **「手机操控 DSH」已经很拥挤。** 至少五六个项目在做，其中 DSH Desktop 也有 Android 原生 App，功能列表（步骤插话 / 排队、审批、提问、图片、模型、目标和计划、子代理）和我们很接近。
2. **DSHRemote 的差异主要在安全和接入方式上，这是实打实的：**
   - 局域网上只提供 TLS，App 固定证书公钥，不比对主机名但也不留「仍然继续」的口子。同类项目里只有 DSH Mobile 做到了类似程度（私有 CA 固定），DSH Desktop 的局域网模式明文传输，dsh-coding-remote-kit 首次加载可被中间人攻击，MobileVC 本身没有认证；
   - 不提供公网隧道、不经云端；
   - 外观层接口，不反向代理 DSH 的网页、不放开通用 `/api`（ADR 0007）；
   - 用官方 Remote API 以 owner 身份接入，和 Desktop 共享运行中的会话；HAPI 的 ACP 接入做不到这一点。
3. **「多 agent 的手机客户端」更拥挤，而且有成熟的大项目。** Happy、HAPI、T3 Code、CC Pocket 都已支持 Claude Code 和 Codex，有 Android 客户端，HAPI 还支持 DSH。DSHRemote 再做 Claude Code 适配，至少 5–7 周（见 `claude-code-adapter.md`），做完也只是追上它们的基本功能；能拿来区分的只剩「纯局域网 + 证书固定」。
4. **可以借鉴的做法：**
   - **包装命令**（`dshremote claude`）是业界解决「终端和手机抢同一个会话」的通用办法，比我们上一份调研里「终端会话只读」的方案体验更好；
   - **ACP**：DSH 自带 ACP 模式，Qoder、Gemini CLI 等也支持，HAPI、T3 Code 都用它接一长串 agent。如果以后真要多 agent，ACP 后端是「一次实现覆盖多家」的现实路径，代价是只能用各家共有的功能；
   - 钩子 + 通知的「总是允许」按钮，和 Claude Code 审批里的 `suggestions` 能直接对应。

## 5. 建议

- 想用 Claude Code / Codex 时，**先试用现成的 HAPI（自托管、局域网可用、有 Android）或 Happy**，看能不能满足需求，再决定 DSHRemote 要不要自己做多 agent。
- DSHRemote 保持专注：做「DSH 最深的集成 + 最严的局域网安全」，这是同类项目都没做好的地方。
- 如果之后仍然决定做多 agent，优先考虑包装命令和 ACP 这两条别人验证过的路，而不是只给终端会话提供只读。

## 6. 局限

- 结论来自 README，没有核实代码，功能和安全描述可能和实现不一致；
- HAPI 的 WireGuard 中转由谁运营、T3 Connect 由谁运营，文档里没写；
- DSH 社区项目的成熟度和活跃度没有核实；
- 没有调研 Codex 官方的手机端方案。
