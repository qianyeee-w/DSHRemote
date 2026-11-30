# host — 接 Claude Code、Antigravity 的独立程序

`@kite/host`：独立常驻程序（ADR 0017）= `packages/core` + 通用 ACP 适配器。手机把它当成一台「电脑」配对，通过它操作电脑上的 Claude Code、Antigravity 等支持 ACP 的 agent。方案和进度见 [`docs/plans/host.md`](../docs/plans/host.md)，两个 agent 的实测见 `docs/research/claude-code-acp.md`、`antigravity-acp.md`。

Node，ESM，纯 JavaScript + JSDoc 类型。动手前先读根目录的 `AGENTS.md` 和 `packages/core/AGENTS.md`。

## 命令

依赖装在仓库根目录（`npm install`）。下面的命令在 `host/` 下运行：

```sh
npm start             # 启动 host（数据目录见下）
npm run lint          # ESLint
npm run typecheck     # tsc --noEmit
npm test              # 单元测试和用假 ACP agent 跑的整体测试
npm run check         # 以上三项。提交前必须通过
npm run smoke -- claude-code   # 真实 agent 的冒烟测试：花额度，手动跑，不进 CI。改了适配器或升级 agent 版本时跑
npm run smoke -- antigravity   #   需要本机已经登录 claude / agy
npm run pack          # 安装包 dist/kite-host-<版本>.tgz（core 和 ws 打包在里面，Claude Code 的适配器安装时下载）
npm run package-check -- <安装包>  # 装到临时目录、用默认配置启动、读 /v1/info（CI 在 Linux 和 Windows 上跑）
```

给用户的安装和使用说明在 `README.md`（会进安装包）。开机自启：`kite-host service install | uninstall | status`（`src/service.js`）。

core 改动后同样要跑 `packages/core` 和 `plugin/` 的检查。

## 数据目录和配置

- 数据目录：`KITE_HOST_HOME` 优先；Windows `%LOCALAPPDATA%\kite-host`；其他 `$XDG_DATA_HOME/kite-host`（默认 `~/.local/share/kite-host`）。
- `config.json`：第一次启动时生成，用户手动改，非法值和未知的键直接报错。端口默认 3192（局域网）、3193（配对页），和 DSH 插件错开。
- `agents`：`{ id, name, command, args, env, planTool? }`。`command` 为 `builtin:claude-agent-acp` 时用运行 host 的 node 启动自带的 Claude Code 适配器（`@agentclientprotocol/claude-agent-acp`，版本锁定在 package.json）。
- 其他文件：TLS 身份、`devices.json`、`relay.json`（和插件相同，core 管理）；`sessions.json`、`workspaces.json`、`agents.json`；`sessions/<id>.jsonl`（消息和轮次）；`images/`（手机发的图片）。

## 目录

```
host/
├── index.js              # 命令行入口
├── src/
│   ├── host.js           # 组装 core 和适配器（对照 plugin/index.js）
│   ├── config.js         # 配置文件的默认值和校验
│   ├── paths.js          # 数据目录
│   ├── service.js        # 开机自启：systemd 用户服务、Windows「启动」文件夹
│   ├── log-file.js       # 后台运行时的日志文件（5 MB 轮换）
│   ├── versions.js       # 支持的 agent 版本（按 agentInfo.name 认）
│   ├── facade.js         # core 的 Backend + StreamHub：按会话找 agent、能力表、501、并发上限、状态文件
│   ├── session.js        # 一个会话：轮次和排队、草稿、工具调用、审批和提问、每次打开都设权限模式
│   ├── transcript.js     # 消息和轮次的 JSONL 记录、历史分页、图片
│   └── acp/
│       ├── rpc.js        # JSON-RPC over stdio
│       ├── agent.js      # 一个 agent 进程：启动、initialize、会话方法、崩溃后重启
│       └── mapping.js    # ACP → Kite 的纯函数转换
└── test/
    ├── fake-agent/       # 假 ACP agent，模拟 Claude Code 和 Antigravity 两种风格
    ├── unit/             # 单元测试、整体测试（真实 TLS + 假 agent）
    ├── package/          # 安装包检查
    └── smoke/            # 真实 agent 的冒烟测试
```

## 约定

- **ACP 只在 `src/acp/` 和 `session.js` 里出现**，外观层（`facade.js`）和 App 看不到 ACP 的格式。两个 agent 的差别按 ACP 的通用字段处理（`kind`、`category`、JSON Schema），不写 `if (agent === 'claude')` 这样的特例；确实需要时放进配置（例如 `planTool`）。
- 安全约束见 `docs/security.md`「host」一节：权限模式每次打开会话都显式设置；「全部放行」类模式不给手机；不经手凭据；拒绝 agent 的 `fs/*`、`terminal/*` 请求；agent 的原始错误信息和 stderr 不进响应和日志。
- JSON-RPC 判断请求和通知看有没有 `id` 字段，不看真假（Claude Code 的适配器的请求 id 从 0 开始）。
- 子进程直接启动，不经过 shell；Windows 上 npm 的 `.cmd` 包装不能直接 spawn，要写 node + 脚本路径。
- 测试里的 agent 一律用 `test/fake-agent/`，真实 agent 只在冒烟测试里用。
