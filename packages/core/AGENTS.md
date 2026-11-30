# packages/core — 电脑端的公共部分

`@kite/core`：和具体 agent 无关的部分（ADR 0017）。局域网 TLS 和证书指纹、配对码和设备 token、外观层的 HTTPS / WSS 服务（`/v1/*` 路由白名单和实时流）、中继隧道（ADR 0016）、本机配对页、状态文件。DSH 插件（`plugin/`）和以后的独立程序 host 都用它，不单独发布。

Node，ESM，纯 JavaScript + JSDoc 类型。动手前先读根目录的 `AGENTS.md`。

## 命令

依赖用 npm workspaces 装在仓库根目录，**在仓库根目录**运行 `npm install`（CI 用 `npm ci`）。下面的命令在 `packages/core/` 下运行：

```sh
npm run lint          # ESLint
npm run typecheck     # tsc --noEmit（checkJs，严格模式）
npm test              # 单元测试：node --test test/unit
npm run check         # 以上三项一起跑。提交前必须通过
npm run browser-check # 用系统安装的 Chrome（BROWSER_CHANNEL=msedge 用 Edge）点一遍配对页上的按钮
                      # 单元测试用 Node 客户端手动设置 Origin，测不出浏览器的行为；改配对页时必须跑
```

core 改动后，还要在 `plugin/` 下跑 `npm run check`，以及插件 `AGENTS.md` 里和改动相关的真实 DSH 检查（`load-check`、`contract`、`e2e`）：插件是 core 现在唯一的使用者。

## 目录

```
packages/core/
├── src/
│   ├── backend.js        # 外观层和具体 agent 之间的约定：Backend、StreamHub 接口，FacadeError、BackendUnavailableError，
│   │                     #   BackendDescriptor（/v1/info 的后端字段、不可用时的文字）、BackendView（配对页的后端那一行）
│   ├── config.js         # 配置校验：非法值、未知键直接报错，不静默回退
│   ├── storage.js        # 调用方指定目录下的状态文件：原子写入、POSIX 0700/0600、损坏时报错
│   ├── directories.js    # 创建／导入项目的有限目录操作（ADR 0013）
│   ├── listen-error.js   # 端口监听失败时给用户看的错误
│   ├── content/          # 消息内容的公共规则（DSH 插件和 host 共用）：plain-text.js（Markdown → 一行纯文字）、
│   │                     #   clip.js（工具输入输出的截断、命令输出保留开头和末尾）、images.js（App 发来的图片的校验、读出宽高）
│   ├── tls/
│   │   ├── der.js        # 最小 DER 编码器（只够生成一种证书）
│   │   ├── certificate.js# 自签名证书签发、续期判断、SPKI 指纹
│   │   └── identity.js   # 加载或创建 TLS 身份；续期时沿用原私钥，指纹不变
│   ├── pairing/
│   │   ├── codes.js      # 一次性配对码：5 分钟、用一次作废、输错 5 次锁定 1 分钟（只在内存中）
│   │   └── devices.js    # 设备登记：token 只存 SHA-256、恒定时间比较、撤销、上限 20 台
│   ├── server/
│   │   ├── https.js      # 局域网 HTTPS 服务（只提供 TLS 1.2+）；createRelayServer：经中继进来的连接用的 HTTPS 服务（不监听端口）
│   │   ├── origin.js     # 局域网连接还是非局域网连接（经中继）：判断只在这里，非局域网连接不提供配对
│   │   ├── body.js       # JSON 请求体读取与字段校验（大小、Content-Type、控制字符）
│   │   ├── routes.js     # /v1/* 路由表：外观层操作的白名单 + Bearer token 认证
│   │   └── stream.js     # /v1/stream：握手认证、拒绝带 Origin 的握手、连接数和消息大小限制、心跳、撤销即断开
│   ├── relay/
│   │   ├── settings.js   # 中继配置和 relayId（relay.json）：配置校验、token 留空沿用、损坏时报错
│   │   └── tunnel.js     # 电脑端的中继隧道（docs/relay-protocol.md）：先核对中继指纹再发 token、登记、退避重连、数据连接
│   ├── admin/
│   │   ├── server.js     # 本机配对页服务：只监听 127.0.0.1；Host 校验 + Origin / Content-Type / CSRF token 三重校验
│   │   ├── page.js       # 配对页 HTML（服务端渲染、无脚本、全部转义）与配对二维码内容
│   │   ├── addresses.js  # 选出放进二维码的本机地址
│   │   └── open-browser.js # 第一次启动时打开配对页（不经过 shell）
│   └── vendor/           # 原样复制的第三方代码（二维码），见 vendor/README.md
└── test/
    ├── unit/             # 单元测试（*.test.js）
    ├── helpers/          # fake-relay.js（测试中继隧道用的假中继）、pinned-client.js（按指纹固定证书的客户端和 WebSocket，校验方式与 App 一致；插件的测试和脚本也用它）
    │                     #   backend.js（和具体 agent 无关的测试用后端描述）、stub-facade.js（不涉及后端的路由测试用）
    └── browser/          # 真实浏览器操作配对页（playwright-core，使用系统安装的 Chrome / Edge）
```

使用方式：`import { createRouter } from '@kite/core/server/routes.js'`（`package.json` 的 `exports` 把 `@kite/core/<路径>` 映射到 `src/<路径>`）。

## 约定

- **不能出现具体 agent 的代码**：不 import `plugin/` 下的任何东西，不出现 DSH 等 agent 的接口、字段和文字。和 agent 有关的部分通过 `src/backend.js` 的接口由调用方传入（`Backend`、`StreamHub`、`BackendDescriptor`、`BackendView`、`listenError` 的 `conflictHint`、`openStorage` 的目录和 `restartHint`）。
- 每个 JS 文件第一行写 `// @ts-check`，用 JSDoc 标注类型。类型检查不通过，不能提交。
- 运行时依赖只允许 `ws`。其他库要么放进 `src/vendor/` 并保留原许可证声明，要么先写 ADR。开发依赖不受此限制。
- **新增 `/v1/*` 接口只能通过 `src/server/routes.js` 的路由表**，并且必须先写进 `docs/protocol.md`。`auth: false` 只能用于 protocol.md 中标注「无需认证」的接口（安全红线第 3、8 条）。
- 路由只通过 `Backend` 访问后端。`FacadeError` 原样转成错误响应；`BackendUnavailableError` 转成 503，文字用 `BackendDescriptor.unavailable`，不用错误自己的 message。
- **配对只在局域网提供**：非局域网连接由 `createRelayServer` 在 `server/origin.js` 中标记，路由用 `isLanRequest(req)` 判断。以后加新的公网连接方式，也只在 `origin.js` 这一处标记，不要在别处根据 IP 或请求头判断。
- 中继的登记 token 只在 `relay.json` 和连接中继时的请求头里出现，不进日志和错误信息，配对页上只显示「已设置」。
- 错误响应统一用 `sendError()`，`message` 中不得出现 token、配对码、文件路径或原始异常信息。
- 状态文件一律通过 `src/storage.js` 读写，不要直接用 `fs` 写状态目录。设备 token 只存哈希。
- 目录异常必须转换成不含路径的错误（ADR 0013）。
- 代码要能同时在 Windows 和 Linux 上运行：路径一律用 `path.join` 拼接；启动子进程时不依赖 shell 或 `.cmd` 包装。
- 打进插件安装包的只有 `package.json` 的 `files`（`src`、`LICENSE`），测试和配置不会进去（`plugin/scripts/pack.mjs` 会检查）。
