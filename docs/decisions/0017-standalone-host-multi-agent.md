# 0017 独立常驻程序 host，通过适配器支持 Antigravity、Claude Code

- 状态：已接受
- 日期：2026-11-28
- 补充：[0005](0005-dsh-public-api-only.md)（只对 DSH 适配器有效）、[0007](0007-plugin-facade-api.md)（外观层扩展到所有 agent）
- 依据：[同类项目调研](../research/similar-projects.md)、[Claude Code 适配调研](../research/claude-code-adapter.md)

## 背景

用户要用手机操控 Claude Code 和 Antigravity，并希望以后出现新工具时能尽快适配。现在的插件是装在 DSH 里面的，借 DSH 的进程持有会话；Claude Code 和 Antigravity 没有这样能长期加载第三方代码的宿主。

业界的通用做法是 ACP（Agent Client Protocol）：agent 作为子进程启动，用 stdio 交换 JSON-RPC。Antigravity 官方提供 `agy acp`（ACP v1），Qoder、CodeBuddy、Kimi 等也支持；Claude Code 有基于 Agent SDK 的 ACP 适配器。

项目只自用，不公开发布（0015）。

## 决策

**代码结构**

- 把 TLS、证书、配对、设备 token、HTTPS/WSS 外观层从 `plugin/` 抽到 `packages/core/`。
- `plugin-dsh/`（原 `plugin/`）= core + DSH 适配器，**行为不变**。DSH 继续作为插件运行，保留和 Desktop 共享运行中会话的能力。
- 新增 `host/`：独立常驻程序（Node，Windows 和 Linux，开机自启：systemd 用户服务／Windows 计划任务），= core + 其他 agent 的适配器。有自己的配置文件、数据目录和配对页。
- 手机把 DSH 插件和 host 当成两台「电脑」分别配对。

**适配器**

- 所有 agent 实现同一个 `AgentAdapter` 接口，外观层只调用这个接口。各 agent 的调用集中在各自的适配器目录里，和现在 `plugin/src/dsh/` 的约束相同。
- **通用 ACP 适配器**：配置里写 `{ id, name, command, args, env }` 就能接一个支持 ACP 的 agent，不用写代码。
- Antigravity：用通用 ACP 适配器 + `agy acp`。
- Claude Code：第一步也用通用 ACP 适配器（Claude Code 的 ACP 适配器，用户自己安装）；ACP 不够用的地方（列出历史会话、「以后都允许」、额度）再补一个 Agent SDK 原生适配器，届时另写 ADR。
- **只接自己启动的会话**：Antigravity IDE 里的会话、终端里正在运行的 `claude` 会话，手机不能操作（Claude Code 的终端会话可以只读，见调研 4.1）。

**协议**

- `/v1/info` 增加 `agents` 列表和每个 agent 的 `capabilities`（例如有没有工作区、分支、计划、模型切换、「以后都允许」）；会话带 `agent` 字段。App 按能力显示功能，没有的能力不显示，不报错。
- 先改 `protocol.md`，再改两端。

**安全**

- 安全红线第 8 条扩展到所有 agent：**不向 App 透传 ACP 或任何 agent 的原生协议**，只提供 `protocol.md` 列出的操作。
- host 不经手任何 agent 的登录凭据：agent 用本机已有的登录（`agy` 的登录、`claude` 的 `/login`），host 只负责启动进程。
- 能让手机切换到「完全放行」类权限模式（如 Claude Code 的 `bypassPermissions`）之前，先在 `security.md` 里写明边界。

## 理由

- ACP 已经被主流工具支持，一个通用适配器能覆盖多个 agent，新工具大多只需加配置，满足「尽快适配」。
- 抽出 core 后，DSH 插件和 host 共用同一套安全代码，不会出现两份实现。
- DSH 保持插件形态，不为统一而丢掉最好的体验。

## 代价 / 后果

- host 要自己管子进程：每个活跃会话一个 agent 进程（Claude Code 约 400 MB），要做空闲回收、并发上限、崩溃恢复。
- ACP 只覆盖各家共有的功能；历史会话能否列出和恢复（`session/list`、`session/load`）要在动手前对 `agy acp` 和 Claude Code 的 ACP 适配器实测。
- 条款：自用、用本机自己的登录，风险低；不公开发布。如果以后改为公开发布，要重新评估 Claude Code 的认证方式。
- `spec`、`AGENTS.md`（架构、版本基线、子项目说明）、`security.md` 要更新；兼容性检测（M3 T1）要扩展到 `agy` 和 Claude Code 的版本。
