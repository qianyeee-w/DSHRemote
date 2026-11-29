# plugin/ — 电脑端插件

DSH 插件（Node，ESM，纯 JavaScript + JSDoc 类型），装在官方 Desktop 或 `dsh web` 上。插件 = `packages/core`（和具体 agent 无关的部分：TLS、配对、外观层服务、配对页，见 `packages/core/AGENTS.md`）+ 这里的 DSH 适配层（ADR 0017）。动手前先读根目录的 `AGENTS.md`，以及实施方案 `docs/plans/m1-plugin.md`。

## 命令

依赖用 npm workspaces 装在仓库根目录：**在仓库根目录**运行 `npm install`（CI 用 `npm ci`），插件目录下没有自己的 `package-lock.json`。下面的命令在 `plugin/` 下运行：

```sh
npm run lint         # ESLint
npm run typecheck    # tsc --noEmit（checkJs，严格模式）
npm test             # 单元测试：node --test test/unit
npm run check        # 以上三项一起跑。提交前必须通过
npm run load-check   # 把插件装进真实的 dsh web（基线版本），确认插件被加载且处于 active 状态；
                     # 再占住局域网端口重启 DSH，确认插件被标记为 failed、插件列表给出端口被占用的说明、DSH 本身不退出
                     # DSH_VERSION=0.2.3 指定其他版本；DSH_BIN=<dsh 的 JS 入口> 复用已安装的 DSH
                     # DSH_INSTALL_DIR=<目录> 把 DSH 装在固定目录并复用，避免每次重新安装
                     # 同时检查插件已通过适配层连上 DSH（配对页显示「已连接」，/v1/info 报告正确的 DSH 版本）
npm run contract     # DSH 接口契约测试：假模型服务驱动真实 dsh web，通过适配层逐项验证插件依赖的接口
                     # 环境变量同 load-check；stdout 最后一行是 JSON 结果，失败的项目就是适配层要改的地方
npm run e2e          # 端到端测试：插件装进真实 dsh web，模拟手机走完配对 → 实时流 → 流式输出 → 任务完成通知
                     # → 提问和审批（含在 Desktop 上处理）→ DSH 重启后恢复 → 撤销设备。环境变量同 load-check
npm run dev-server   # 给 App 开发用的服务器：真实 dsh web + 本插件 + 假模型（关键词驱动：ASK / SHELL / STREAM / THINK / SLOW / MARKDOWN / FAIL / TODO / GOAL / LONGOUT）
                     # 默认局域网端口 3290、配对页 3291，--port / --admin-port / --bind / --home 可改；数据目录默认 ~/.cache/kite-dev，
                     # 重启后指纹和已配对设备保留。子命令：pair（打印配对二维码）、devices、revoke、restart（重启 DSH）、stop、status，
                     # 加 --json 输出机器可读结果。前台运行时可按 p / d / r / q。用法见 scripts/dev-server.mjs 开头
                     # 真机验证用的子命令（用临时设备完成，做完立即撤销）：send <文字>（给最近的会话发消息）、
                     # decide allow|reject（模拟在 Desktop 上处理审批）、impostor（证书不同的 TLS 服务，默认 3292）
npm run relay-e2e    # 中继的端到端测试：编译 relay/（需要 Go：PATH 上的 go、GO 环境变量或 ~/.local/go），真实 dsh web + 插件，
                     #   模拟手机经中继调用接口和实时流、经中继配对被拒绝、中继重启后重连（环境变量同 e2e）
npm run dev-server-check  # 用临时目录和空闲端口把 dev-server 的功能走一遍（环境变量同 e2e）
                     # dev-server 的工作目录会被 git init 成独立的空仓库：DSH 每一轮结束时会把工作目录所在的整个 git 仓库快照到 /tmp
node scripts/verify.mjs   # 真机验证：检查装在官方 Desktop（或 dsh web）里的插件，模拟手机走一遍对外接口
                     # 用法见 docs/plans/m1-windows-verification.md；输出的 JSON 不含 token 和配对码
node scripts/dsh-compat.mjs run --version 0.2.3 --out <目录>  # DSH 新版本兼容性检测（M3 T1）：用指定版本依次跑 load-check、contract、e2e，
                     # 结果写成 JSON。candidates 列出要检测的版本，report 为失败的版本开 issue（--dry-run 只打印）。
                     # 由 .github/workflows/dsh-compat.yml 每天调用，用法见脚本开头；三个检测脚本的 stdout 最后一行
                     # 都必须是带 results 数组的 JSON（{ check, ok, results: [{ name, ok, detail }] }），改这些脚本时不要破坏
npm run pack         # 生成插件安装包 dist/kite-plugin-<版本>.tgz（M3 T3），@kite/core 和 ws 打包在内；--out <目录> 改输出位置
                     # 打包后检查内容（不能有 test/、scripts/、开发依赖、密钥和证书；@kite/core 只带 src 和 LICENSE）。把它装进 dsh web 检查：
                     # KITE_PLUGIN_PACKAGE=dist/kite-plugin-<版本>.tgz npm run load-check
node scripts/release.mjs bump|check-version|notes|check-apk  # 发布用（M3 T4）：统一修改版本号、检查版本一致、
                     # 从 CHANGELOG.md 取更新说明、检查 release APK 的签名证书和版本。由 release.yml 调用，用法见脚本开头
                     # 版本号在 android/gradle.properties、plugin/package.json、根目录 package-lock.json 的 packages.plugin 三处
npm run capture-fixtures  # 从真实 dsh web 重新录制单元测试用的数据，写到 test/fixtures/dsh-<版本>/
                     # 转换器（transcript.js、facade.js）的单元测试只用录制的数据，不手写 DSH 的格式
```

`load-check`、`contract`、`e2e` 和用 npm 版 `dsh` 安装插件，都要求 **PATH 上有 pnpm**（`npm install -g pnpm`）。npm 版的 `dsh plugin add` 内部会调用 pnpm；官方 Desktop 自带依赖管理，不受影响。

**提交前**：本任务的 `npm run check` 必须全部通过；改动涉及加载时，还要跑通 `npm run load-check`；改动涉及 DSH 接口（`src/dsh/`）时，还要跑通 `npm run contract`；改动涉及实时流、配对或对外接口时，还要跑通 `npm run e2e`；改动涉及中继（`packages/core/src/relay/`、`server/origin.js`、`relay/`）时，还要跑通 `npm run relay-e2e`；改动涉及 `packages/core` 时，还要在 `packages/core/` 下跑通 `npm run check`（改配对页时还有 `npm run browser-check`）；改动涉及 dev-server 或 `test/helpers/dsh-runtime.mjs` 时，还要跑通 `npm run dev-server-check`（dsh-runtime 被 load-check、contract、e2e 共用，这三项也要跑）。我们直接推送 `main`，CI 只能事后发现问题，所以本地验证不能省。

## 目录

完整目录规划见 `docs/plans/m1-plugin.md` 第 2 节。当前已有：

```
plugin/
├── index.js              # 插件入口：name / inject / apply，只负责组装和生命周期
├── cordis.patch.yml      # 插件挂载与默认配置
├── src/
│   ├── vendor/           # DSH 专属的第三方代码（dsh-turn-usage），见 vendor/README.md
│   └── dsh/              # DSH 适配层：插件访问 DSH 的唯一入口
│       ├── versions.js   # 支持的 DSH 版本范围（唯一定义处）、从入口路径读取 DSH 版本
│       ├── descriptor.js # 给 @kite/core 的描述：/v1/info 的 dsh 字段、DSH 不可用时的文字、配对页上 DSH 的一行
│       ├── home.js       # 插件的状态目录 <DSH_HOME>/kite/
│       ├── connection.js # 登录（启动 token 换 cookie）、一元调用、mux 流、$events 订阅与回答、断线重连
│       ├── facade.js     # 外观层：protocol.md 的操作 → DSH 接口调用 → protocol.md 的数据结构；DSH 错误 → FacadeError；发消息去重
│       ├── live.js       # 实时状态：会话摘要的变化、任务完成（8 秒）、待处理事项广播；会话消息的增量推送和流式草稿
│       ├── attention.js  # 待处理事项（审批、提问）：跟踪 waterfall / cancel、重连后重新同步、回答与 409 判断
│       ├── usage.js      # 用量与上下文（落地方案 B4）：只从 session/projections 提取 tokenUsage、contextPressure 的几项
│       ├── plan.js       # 计划（落地方案 B5）：只从 session/projections 提取 goal、todos 的几项
│       └── transcript.js # DSH 会话日志 → 消息结构（protocol.md 5.2），以及分页切点的修正；轮次和本轮用量（用 src/vendor/dsh-turn-usage.mjs）
├── scripts/
│   ├── verify.mjs        # 真机验证脚本（M1 T10），复用 packages/core/test/helpers/pinned-client.js
│   ├── dev-server.mjs    # 给 App 开发用的服务器（M2 T1）：复用 dsh-runtime.mjs 和 fake-llm.mjs，不改插件代码
│   ├── dev-server-lib.mjs# dev-server 的纯函数（参数、读取配对页、终端二维码），有单元测试
│   ├── dsh-compat.mjs    # DSH 新版本兼容性检测的命令行入口（M3 T1），由 dsh-compat.yml 调用
│   ├── dsh-compat-lib.mjs# 兼容性检测的纯函数（选版本、解析检测结果、issue 内容），有单元测试
│   ├── pack.mjs          # 生成插件安装包（M3 T3）
│   ├── pack-lib.mjs      # 安装包的纯函数（文件名、包里的 package.json、内容检查），有单元测试
│   ├── release.mjs       # 发布用的命令（M3 T4），由 .github/workflows/release.yml 调用
│   └── release-lib.mjs   # 发布的纯函数（版本号、更新说明、APK 检查），有单元测试
└── test/
    ├── unit/             # 单元测试（*.test.js）
    ├── helpers/          # 测试辅助：fake-dsh.js（模拟 DSH 的 HTTP + mux，单元测试用）
    │                     #   dsh-runtime.mjs（安装并启动真实 dsh web，load-check 和 contract 共用；
    │                     #   设置 KITE_PLUGIN_PACKAGE 时从安装包安装插件）、png.js
    │                     #   按指纹连接的客户端在 packages/core/test/helpers/pinned-client.js
    ├── fixtures/         # 从真实 DSH 录制的数据（npm run capture-fixtures），按 DSH 版本分目录
    ├── load/             # 加载检查：装进真实 dsh web，确认 active、连上 DSH，并按指纹访问 /v1/info
    ├── e2e/              # 端到端测试：模拟手机，只通过插件对外的接口和本机配对页操作；relay-e2e.mjs 是经中继的，relay-dns.mjs 让 dsh web 把 relay.test 解析到本机
    ├── dev-server/       # dev-server 检查（npm run dev-server-check）
    └── contract/         # 契约测试：fake-llm.mjs（假模型服务）+ contract.mjs；capture-fixtures.mjs（录制测试数据）
```

## 约定

- 和具体 agent 无关的东西放进 `packages/core`，不要写在插件里；插件只放 DSH 适配层和 DSH 插件的入口。core 的约定见 `packages/core/AGENTS.md`。
- 创建／导入项目的有限目录操作在 `@kite/core/directories.js`，仅浏览一级目录和创建单个子目录；DSH 工作区登记仍经 `src/dsh/facade.js` 调用公开 `workspace/create`。目录异常必须转换成不含路径的错误，详见 ADR 0013。

- 每个 JS 文件第一行写 `// @ts-check`，用 JSDoc 标注类型。类型检查不通过，不能提交。
- 运行时依赖只允许 `@kite/core` 和 `ws`。其他库要么放进 `src/vendor/` 并保留原许可证声明，要么先写 ADR。开发依赖不受此限制。
- 必需的 DSH 服务只有 `webServer` 和 `connection`，写在 `inject` 里（单元测试会检查）。另外**可选地**用 `ctx.inject(['llm'], …)` 等模型服务，只调用 `ctx.llm.listModels` 读能否看图（ADR 0014），拿不到时插件照常工作。不允许访问其他服务或私有字段。
- **所有对 DSH 的调用都必须放在 `src/dsh/` 适配层里**，其他模块只能调用适配层，不能直接访问 DSH。支持的 DSH 版本范围只在 `src/dsh/versions.js` 中定义，`package.json` 的 `engines.dsh` 必须和它一致（单元测试会检查）。这是为以后的「DSH 新版本自动适配」预留的设计，见 `docs/roadmap.md`。
- 测试代码（`test/` 下）可以直接调用 DSH 的接口，用来做验证；插件代码不可以。
- DSH 的端口每次启动都可能变化，**每个请求都要实时读取** `ctx.webServer.port`，不要缓存（`DshConnection` 已经这样做）。DSH 自己开启 TLS（`ctx.webServer.protocol` 为 `https:`）时，v1 视为 DSH 不可用。
- 一个 `DshConnection` 只打开一条 `$events` 流，所有模块通过 `onEvent()` 共享它。不要为了订阅事件再建一个 `DshConnection`：DSH 会把它当成另一个客户端，回答审批时另一条流会收到 cancel。
- `DshConnection` 的每次调用都要传 `actor`：替哪台设备调用就传它的 `deviceId`，插件自身的调用传 `PLUGIN_ACTOR`。现在都以 owner 身份访问 DSH，这个参数是为以后的受限身份预留的（`docs/roadmap.md` 第 2 条）。
- 插件的生命周期用 `ctx.effect()` 管理。加载时不要阻塞等待 DSH 启动，在后台轮询即可。
- **日志**：使用 `ctx.logger`，并且带上 `[kite]` 前缀。`dsh web` 默认不输出插件的 info 日志，所以排查问题时不能指望日志；需要让用户看到的状态，要显示在本机配对页上。
- 状态文件一律通过 `@kite/core/storage.js` 读写（插件的目录由 `src/dsh/home.js` 给出），不要直接用 `fs` 写状态目录。设备 token 只存哈希。
- 路由（`@kite/core/server/routes.js`）不直接调用 `DshConnection`，只调用 `src/dsh/facade.js`。外观层抛出的 `FacadeError` 由路由原样转成错误响应，`DshUnavailableError`（继承 `BackendUnavailableError`）转成 503，文字来自 `src/dsh/descriptor.js`；`FacadeError` 的 message 里不放 DSH 的原始错误信息。
- **新增 `/v1/*` 接口只能通过 `@kite/core/server/routes.js` 的路由表**，并且必须先写进 `docs/protocol.md`。
- 新增配置项时，同时修改 `@kite/core/config.js` 的 `DEFAULT_CONFIG` 和 `cordis.patch.yml`（单元测试会检查两者一致）。
- 插件代码要能同时在 Windows 和 Linux 上运行：路径一律用 `path.join` 拼接；启动子进程时，用 `process.execPath` 运行 JS 入口，不要依赖 shell 或 `.cmd` 包装。

## 安装方式

详细的行为和依据见 `docs/research/dsh-plugin-install.md`。

- **安装包（用户使用这种方式）**：在 Desktop 的「插件 → 添加插件」中填 `kite-plugin-<版本>.tgz` 的绝对路径；`dsh web` 用 `dsh plugin --profile web add <tgz 的绝对路径>`。插件会被复制进 profile。安装后 `.tgz` **不能删除或移动**，profile 以后的 pnpm 操作还会读取它。
- **源码目录（开发用）**：先在仓库根目录运行 `npm install`（DSH 只链接目录，不安装依赖；`@kite/core` 和 `ws` 从仓库根目录的 `node_modules` 解析），再在 Desktop 中填写插件目录的绝对路径；`dsh web` 用 `dsh plugin --profile web add -w <插件目录的绝对路径>`（需要 PATH 上有 pnpm）。
- npm 版的 `dsh` 命令不允许管理 `desktop` profile，Desktop 上只能通过界面安装。
- 升级：直接安装新版本，或先卸载再安装。插件数据在 `<DSH_HOME>/kite/`，配对不受影响。

## 可复用的参考实现

之前写过的 `dsh-tailnet-remote`（Tailscale 版）已经在 DSH 0.2.2-rc.1 上验证过下面这些做法：读取 DSH 端口、用 `authenticatedUrl()` 换取 DSH cookie、把 Host / Origin 改写为回环地址后转发、转发 WebSocket、本机页面的访问控制。DSH 接口的实测结论见 `docs/research/dsh-session-api.md`。
