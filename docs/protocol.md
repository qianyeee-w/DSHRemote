# App ↔ 电脑端 接口约定（协议 v1，草案）

本文件是 App 和电脑端之间接口的**单一事实来源**。接口有任何变化，先改这里，再改两端代码。

**电脑端**指 App 连接的那一端，有两种实现，共用 `packages/core`，对 App 提供同一套接口（ADR 0017）：

- **DSH 插件**（`plugin/`）：装在 DSH 里，操作 DSH 的会话。
- **host**（`host/`）：独立的常驻程序，通过适配器操作 Claude Code、Antigravity 等 agent。

下文写「插件」的地方是 DSH 插件自己的行为（大多和 DSH 的接口有关）；写「电脑端」的是两者共同的行为。

> **待实现**：标「待实现」的部分（多个 agent、中继，ADR 0016、0017）已经定下，各端按它开发，现有的 DSH 插件和 App 还没有实现。实现后去掉这个标记。

> 状态：M1 已按本文实现（外观层，见 [DSH 会话接口调研](research/dsh-session-api.md) 和 [ADR 0007](decisions/0007-plugin-facade-api.md)），插件的契约测试和端到端测试覆盖了本文的接口。在 Windows 官方 Desktop 上的实机验证见 M1 计划的 T10。

## 1. 传输

- 插件在局域网端口（默认 `3190`）上**只提供 TLS**（HTTPS / WSS），不提供明文 HTTP。
- 证书：电脑端首次运行时生成 ECDSA P-256 密钥和自签名证书，保存为数据目录下的 `tls-key.pem` 和 `tls-cert.pem`（DSH 插件的数据目录是 `<DSH_HOME>/kite/`）。
  - 证书有效期 10 年，到期前 30 天内自动用**同一把私钥**重新签发；证书损坏或与私钥不匹配时也会重新签发。这几种情况下指纹都不变。
  - TLS 版本：只接受 TLS 1.2 及以上。
- **指纹**：证书公钥（SubjectPublicKeyInfo，DER 编码）的 SHA-256，用 base64url 编码，不加填充。
  - 固定的是公钥而不是整张证书，所以证书到期后用同一个密钥重新签发，指纹不变，手机不需要重新配对。
  - 只有重新生成密钥时指纹才会变，这时所有手机都要重新配对。
- App 不使用系统的证书信任链，**只校验指纹**。App 也不比对主机名：用户可能用 IP、主机名或 Tailscale 地址连接，同一台电脑的地址还会变化。App 的主机名校验（HostnameVerifier）改为**再比对一次指纹**，不能写成全部放行，见 `security.md`「App 端的证书校验」。

### 1.1 经中继连接（ADR 0016）

离开局域网时，App 可以通过用户自己部署的中继连接电脑端。中继只转发字节，**TLS 仍然在 App 和电脑端之间直接完成**。

- 用户在电脑的本机配对页上填写中继地址、中继指纹和登记 token（保存在数据目录的 `relay.json`，不进 DSH 的配置文件）。电脑端和中继之间的接口见 [relay-protocol.md](relay-protocol.md)。
- 电脑端主动连到中继，登记一个 `relayId`（ADR 0016 中叫 `hostId`）。App 里的 `hostId` 是手机自己给每台已配对电脑起的编号，和 `relayId` 无关。
- App 用 TLS 连接 `<relayId>.<中继域名>:<端口>`（端口默认 443），SNI 就是这个主机名。中继按 SNI 找到电脑端，之后原样转发。
- 证书指纹、设备 token、所有 `/v1/*` 接口和实时流都和局域网完全一样：指纹不对照样拒绝连接，中继看不到内容，也冒充不了电脑。App 仍然不比对主机名，只校验指纹。
- `relayId`：26 个字符，字符集 `a-z2-7`（128 位随机数的小写 base32，不带填充），可以直接作为一级域名。电脑端第一次启用中继时生成，保存在数据目录里，之后不变；用户在配对页上重置时才会变。它以明文出现在 TLS 握手和 DNS 查询中，**不是机密**：知道它只能连到电脑端的 TLS 端口，做不了任何需要认证的事。
- App 从 `GET /v1/addresses` 得到中继地址（第 4 节「连接地址」）。**配对二维码不变**：配对只能在局域网进行，配对完成时 App 一定能在局域网读这个接口。
- **配对只在局域网提供**：经中继调用 `POST /v1/pair` 返回 `403 PAIRING_LAN_ONLY`。连接是否来自中继由电脑端自己判断，不依赖中继给出的信息。直接连到局域网端口的都算局域网连接，包括经 Tailscale、VPN 连过来的。
- 选路：App 同时尝试局域网和中继，用先连上的那条；走中继时定期再试局域网，能连上就切过去。两条路校验同一个指纹。

## 2. 配对

### 2.1 二维码

```
kite://pair?v=1&h=<地址>&p=<端口>&fp=<指纹>&c=<配对码>&n=<电脑名>
```

| 字段 | 说明 |
|---|---|
| `v` | 协议版本，当前为 `1` |
| `h` | 电脑的地址（一个 IPv4）。电脑有多个地址时，配对页默认按「192.168/16 → 10/8 → 172.16/12 → 100.64/10（Tailscale 等）→ 其他」的顺序选第一个，用户可以在配对页上切换。配置了 `lanBind` 为具体 IP 时只用这个 IP |
| `p` | 端口 |
| `fp` | 证书指纹 |
| `c` | 一次性配对码：8 位，字符集排除容易混淆的 0/O/1/I/L |
| `n` | 电脑名称，仅用于显示 |

手动输入时，用户填写地址、端口、配对码。这种情况下 App 拿不到指纹，处理方式见 2.3。

### 2.2 配对码规则

- 由用户在本机配对页手动生成，5 分钟内有效，**用一次就作废**。只保存在内存中，DSH 重启后不存在有效的配对码。
- 同一时间只有一个有效的配对码；生成新码时旧码立刻失效。
- 连续输错 5 次后，配对码作废，配对接口锁定 1 分钟（不区分来源，全局锁定）。在本机重新生成配对码会立即解除锁定。
- 输入时忽略大小写、空格和连字符。
- 格式不对的请求（缺字段等）不计入错误次数。

### 2.3 手动输入时如何校验指纹

App 先连接服务器取得证书，计算出指纹，用**大号字体显示指纹的前 8 位**，请用户和电脑配对页上显示的指纹核对，确认一致后才发送配对码。

### 2.4 `POST /v1/pair`（无需认证）

请求：

```json
{ "code": "K7M2Q9XP", "deviceName": "Pixel 8", "platform": "android", "appVersion": "0.1.0" }
```

响应 `200`：

```json
{ "deviceId": "d_...", "token": "<随机 32 字节，base64url>", "host": { "name": "MY-PC", "pluginVersion": "0.1.0" } }
```

- token 只在这个响应里出现一次。插件端只保存它的 SHA-256 哈希。
- App 把 token 和指纹保存在 Android Keystore 加密的存储里。
- 字段要求：`code` 为字符串；`deviceName` 1–64 个字符，不能包含控制字符；`platform` 为小写字母开头的 `[a-z0-9-]`，最长 16 个字符（目前只有 `android`）；`appVersion` 为 `[0-9A-Za-z.+-]`，最长 32 个字符。请求体最大 4 KB，`Content-Type` 必须是 `application/json`。
- 错误：配对码错误、已过期或不存在时返回 `400 PAIRING_CODE_INVALID`（不区分这几种情况）；锁定期间返回 `429 PAIRING_LOCKED`，并带上 `Retry-After`（秒）；已配对设备达到上限（20 台）时返回 `409 PAIRING_DEVICE_LIMIT`。
- 经中继请求时返回 `403 PAIRING_LAN_ONLY`（1.1）：不读请求体，不检查配对码，不计入输错次数。

### 2.5 本机配对页

- 地址：`http://127.0.0.1:3191/`（端口由 `adminPort` 配置），**只监听 127.0.0.1**，不对局域网开放。第一次启动时自动在浏览器中打开（`openAdminOnFirstRun`）。
- 功能：生成或取消配对码、显示配对二维码和手动输入所需的信息、显示证书指纹、列出和撤销已配对设备。
- 访问控制：Host 必须是 `127.0.0.1:<端口>` 或 `localhost:<端口>`；会改变状态的操作只接受 POST，并且同时要求 Origin 为配对页自身、`Content-Type` 为 `application/x-www-form-urlencoded`、表单中带有正确的 CSRF token。页面禁止被嵌入框架，不包含任何脚本。

## 3. 认证

- 除了明确标注「无需认证」的接口，所有请求都必须带上 `Authorization: Bearer <token>`。
- WebSocket 也在握手请求头里带这个 header（OkHttp 支持在 WebSocket 握手时设置请求头）。
- token 无效或已被撤销时返回 `401`，错误码是 `TOKEN_INVALID`，并带上 `WWW-Authenticate: Bearer`。App 收到后停止重连，提示用户重新配对。
- 只接受 `Bearer` 加 43 个 base64url 字符这一种格式，大小写敏感。

## 4. 接口总览

电脑端对 App 提供**外观层**接口（ADR 0007、0017）。App 只依赖本节定义的接口，**不直接接触 DSH 或任何 agent 的协议和数据格式**，ACP 等 agent 的原生协议也不会透传给 App。

| 方法 | 路径 | 认证 | 说明 |
|---|---|---|---|
| GET | `/v1/info` | 无需认证 | `{ protocol: 1, pluginVersion, dsh: { baseline, version, compatible }, agents }`，用于显示在线状态和检查版本。`pluginVersion` 是电脑端程序（DSH 插件或 host）的版本。插件读不到 DSH 版本时，`version` 和 `compatible` 为 `null`；host 没有 `dsh`。`agents` 待实现，见下方「多个 agent」。响应带标准的 HTTP `Date` 头，App 用它估算电脑和手机的时钟差（会话的 `updatedAt` 等时间来自电脑的时钟） |
| POST | `/v1/pair` | 无需认证 | 见 2.4 |
| GET | `/v1/me` | 需要 | 当前设备的信息：`{ deviceId, name, platform, createdAt }` |
| DELETE | `/v1/me` | 需要 | 设备自行取消配对，成功返回 `204`，之后 token 立即失效 |
| GET | `/v1/addresses` | 需要 | 除局域网外还能通过哪些地址连接这台电脑：`{ addresses: [...] }`，见下方「连接地址」 |
| GET | `/v1/workspaces` | 需要 | 工作区列表：`{ workspaces: [{ workspaceId, title, path }] }` |
| GET | `/v1/directories?path=<绝对路径>` | 需要 | 浏览电脑的一级目录，省略 path 时为用户主目录；见下方「创建／导入项目」 |
| POST | `/v1/directories` | 需要 | 在已有父目录下创建一个子目录：`{ path, name }` → `{ path }` |
| POST | `/v1/workspaces` | 需要 | 登记已有目录：`{ path }` → `{ workspace: { workspaceId, title, path }, created }`；重复登记返回已有工作区 |
| GET | `/v1/sessions` | 需要 | 会话列表：`{ sessions: [...] }`，每项的结构见 5.1。已归档的会话不出现（和 Desktop 一致） |
| POST | `/v1/sessions` | 需要 | 新建会话 `{ workspaceId?, agent? }`，返回 `{ sessionId }`。`agent` 待实现，见下方「多个 agent」 |
| GET | `/v1/sessions/{id}/messages?before=<cursor>&limit=<n>` | 需要 | 历史消息分页，从最新的消息向前翻，返回 `{ messages, hasMore, cursor, turns }`，消息结构见 5.2，轮次见 5.4。见下方「历史分页」 |
| GET | `/v1/sessions/{id}/usage` | 需要 | 用量与上下文：`{ context, total }`，见下方「用量」 |
| GET | `/v1/sessions/{id}/plan` | 需要 | 计划：`{ goal, steps }`，见下方「计划」 |
| POST | `/v1/sessions/{id}/prompt` | 需要 | 发消息 `{ requestId, text, images?, mode?: "queue" \| "steer" }`，返回 `{ accepted: true }`。见下方「发消息」「图片」 |
| GET | `/v1/sessions/{id}/images/{imageId}` | 需要 | 这个会话的消息里的一张图片，返回图片本身。见下方「图片」 |
| POST | `/v1/sessions/{id}/fork` | 需要 | 从某一轮之前另开一个对话：`{ requestId, beforeTurn }` → `{ sessionId, workspaceAttached }`，见下方「另开对话」 |
| POST | `/v1/sessions/{id}/cancel` | 需要 | 停止当前任务，不需要请求体，返回 `{ accepted: true }`。会话空闲时也返回成功 |
| GET | `/v1/models` | 需要 | 可选的模型列表：`{ default: { provider, model } \| null, models: [{ provider, providerName, model, name, description?, images? }], imageInput? }`。`images`、`imageInput` 见下方「图片」。待实现：`?agent=<id>`，见下方「多个 agent」 |
| POST | `/v1/sessions/{id}/model` | 需要 | 切换模型 `{ provider, model }`（取值来自 `/v1/models`），返回 `{ model: { provider, model } }`。模型不可用时 `400` |
| GET | `/v1/permission-presets` | 需要 | 权限模式列表：`{ default: string \| null, presets: [{ id, name }] }`，例如 `read-only`、`workspace-write`、`danger-full-access`。待实现：`?agent=<id>`，见下方「多个 agent」 |
| POST | `/v1/sessions/{id}/permission-preset` | 需要 | 切换权限模式 `{ preset }`（取值来自 `/v1/permission-presets`），返回 `{ permissionPreset }`。不在列表中的值 `400` |
| GET | `/v1/thinking-levels?agent=<id>` | 需要 | 思考强度列表（待实现）：`{ default: string \| null, levels: [{ id, name }] }`，见下方「思考强度」 |
| POST | `/v1/sessions/{id}/thinking-level` | 需要 | 切换思考强度 `{ level }`（待实现），返回 `{ thinkingLevel }`，见下方「思考强度」 |
| POST | `/v1/attention/{attentionId}/answer` | 需要 | 处理审批或回答提问，见 5.3，返回 `{ attentionId }` |
| GET | `/v1/stream` | 需要 | WebSocket，所有实时数据都走这一条连接，见第 6 节 |

设备的列表和撤销**只在本机配对页上提供**，不开放给局域网访问。

**多个 agent**（待实现，ADR 0017，协议 v1 的兼容扩展）

一个电脑端可以接多个 agent（例如 host 同时接 Claude Code 和 Antigravity）。`/v1/info` 增加 `agents`：

```json
{
  "protocol": 1, "pluginVersion": "0.2.0",
  "agents": [
    { "id": "claude-code", "name": "Claude Code", "version": "2.1.332", "compatible": true,
      "capabilities": { "workspaces": true, "directories": true, "fork": true, "plan": false, "usage": true,
                        "steer": true, "models": true, "permissionPresets": true, "thinkingLevels": true, "images": true } }
  ]
}
```

- `id`：小写字母开头的 `[a-z0-9-]`，最长 32 个字符，在同一个电脑端里唯一，而且不会变（App 可以保存它）。DSH 插件的是 `dsh`。`name` 只用于显示。
- `version`、`compatible`：这个 agent 的版本，以及是否在电脑端支持的范围内，含义同 `dsh`；读不到时为 `null`。
- 至少有一项。第一项是**默认 agent**。
- DSH 插件继续返回原来的 `dsh` 字段。

`capabilities` 说明这个 agent 有没有某项功能。App 只显示有的功能：**没有的功能不显示入口，也不报错**。

| 能力 | 对应的接口和功能 |
|---|---|
| `workspaces` | `GET`、`POST /v1/workspaces`，新建会话时的 `workspaceId` |
| `directories` | `GET`、`POST /v1/directories`（创建／导入项目）。为 `true` 时 `workspaces` 也一定为 `true`：导入的最后一步是登记工作区 |
| `fork` | `POST /v1/sessions/{id}/fork` |
| `plan` | `GET /v1/sessions/{id}/plan`、`plan.updated` |
| `usage` | `GET /v1/sessions/{id}/usage` |
| `steer` | 发消息时的 `mode: "steer"` |
| `models` | `GET /v1/models`、`POST /v1/sessions/{id}/model` |
| `permissionPresets` | `GET /v1/permission-presets`、`POST /v1/sessions/{id}/permission-preset` |
| `thinkingLevels` | `GET /v1/thinking-levels`、`POST /v1/sessions/{id}/thinking-level`、会话摘要的 `thinkingLevel` |
| `images` | 发消息时的 `images`（相当于这个 agent 的 `imageInput`）。当前模型能不能看图仍看 `/v1/models` 每一项的 `images` |

- 每一项为 `true` 或 `false`。缺少的项按 `false` 处理，App 不认识的项忽略。以后新增功能就是多一项能力。
- 不在表里的接口**每个 agent 都必须提供**：会话列表、新建会话、历史消息、发消息（`queue`）、读图片、停止、处理审批和提问、实时流。
- 本来就可以缺少的字段（`lastReply`、轮次的 `usage`、模型的 `images` 等）不进能力表，仍然是「拿不到就省略」。
- 调用了 agent 没有的功能时返回 `501 NOT_SUPPORTED`。
- **旧电脑端**（没有 `agents` 字段）：App 当它只有一个 agent `{ id: "dsh", name: "DeepSeek Harness" }`，`version`、`compatible` 取 `dsh` 字段，能力全部为 `true`，只有 `images` 仍按 `/v1/models` 的 `imageInput` 判断，`thinkingLevels` 为 `false`（旧电脑端没有这两个接口）。

会话和 agent：

- 每个会话属于一个 agent（会话摘要的 `agent`，见 5.1），建好之后不会变。
- `POST /v1/sessions` 的 `agent`：用哪个 agent 新建会话，取值是 `agents` 中的 `id`。省略时用默认 agent，所以只认识一个 agent 的旧 App 照常可用。不认识的 `id` 返回 `400 BAD_REQUEST`。
- `GET /v1/models?agent=<id>`、`GET /v1/permission-presets?agent=<id>`：这个 agent 的列表，各个 agent 的模型和权限模式互不相同。省略 `agent` 时返回默认 agent 的列表。不认识的 `id` 返回 `400 BAD_REQUEST`，agent 没有这项能力时返回 `501 NOT_SUPPORTED`。切换模型和权限模式时，取值必须来自**会话所属 agent** 的列表。
- 某个 agent 暂时不可用（例如程序没装、启动失败）时，涉及它的请求返回 `503 AGENT_UNAVAILABLE`；其他 agent 不受影响，实时流也不断开。DSH 插件仍然使用 `DSH_UNAVAILABLE`、`DSH_ERROR`、`DSH_INCOMPATIBLE`，App 把它们和对应的 `AGENT_*` 同样处理。

**思考强度**（待实现，协议 v1 的兼容扩展）

模型每次回复前思考多少（Claude Code 的 effort、Antigravity 的 Thinking Level）。只有 `thinkingLevels` 能力为 `true` 的 agent 提供，DSH 插件没有。

- `GET /v1/thinking-levels?agent=<id>`：`{ default, levels: [{ id, name }] }`。`id` 是不透明的字符串，App 原样传回；`name` 只用于显示，按思考由少到多排列。`default` 是新会话的默认值，不知道时为 `null`。`agent` 的规则同 `/v1/models`。
- 会话摘要的 `thinkingLevel`：这个会话当前的思考强度（`id`），读不到时为 `null`；agent 没有这项能力时没有这个字段。
- `POST /v1/sessions/{id}/thinking-level { level }`：取值必须来自会话所属 agent 的列表，否则 `400`；返回 `{ thinkingLevel }`，并推送 `session.updated`。
- 列表可能随模型变化（例如某个模型不支持最高一档）。切换模型后 App 重新读取列表；会话当前的值不在新列表里时，以会话摘要的 `thinkingLevel` 为准。

**连接地址**（ADR 0016）

`GET /v1/addresses` 返回除局域网外还能通过哪些地址连接这台电脑：

```json
{ "addresses": [{ "kind": "relay", "host": "k7m2q3xpa3b4c5d6e7f2g3h4i5.relay.example.com", "port": 443 }] }
```

- `kind`：目前只有 `relay`（1.1）。以后可能增加其他类型（例如 IPv6 直连），App 不认识的 `kind` 忽略。
- `relay`：`host` 为 `<relayId>.<中继域名>`，`port` 为 1–65535。电脑端没有配置中继时 `addresses` 是空数组。
- 局域网地址不在这里，App 用配对时的地址（用户可以在 App 里修改）。
- 局域网和中继都可以调用。App 在配对完成后、每次连上电脑端时读取，用结果**整体替换**这台电脑已保存的非局域网地址；读取失败时保留原来的。电脑端换了中继或重置了 `relayId` 时，经中继就连不上了，App 下次在局域网连上时拿到新地址。
- 旧电脑端返回 `404`，App 只用局域网地址。

**创建／导入项目**（用户确认的后续功能，协议 v1 的兼容扩展）

- 浏览返回 `{ path, home, parent, entries: [{ name, path, hidden }], truncated }`。路径由电脑生成；根目录的 `parent` 为 `null`。只返回直接子目录，结果按名称排序，最多 1,000 项，扫描最多 10,000 个条目；达到限制时 `truncated: true`。`hidden` 表示名称以点开头，不代表 Windows 隐藏属性。
- 使用运行插件的系统账户权限；主目录是起点，不是访问范围限制。支持 Linux 绝对路径和 Windows 完整盘符路径；拒绝 UNC、设备命名空间、相对路径、控制字符。路径最多 4,096 个字符。符号链接／junction 解析为实际目录，实际路径也必须符合规则；失效链接不显示。
- 新目录名为单个路径段，1–128 个字符；拒绝空白、`.`、`..`、分隔符、控制字符、Windows 保留名称／字符及末尾空格或点。只创建一级，不覆盖同名项、不自动创建父目录。两个 POST 请求体最多 16 KB。
- 登记调用 DSH 公开 `workspace/create { request: { path } }`，此前检查实际目录存在；只提取上述字段。`created` 表示是否新登记，不表示创建磁盘目录。
- App 先创建目录，再登记工作区，成功后由用户点击「开始会话」。目录创建成功而登记失败时保留目录，重试只登记同一目录。目录创建响应丢失时提示结果待确认，刷新父目录后由用户选中目录导入；不得自动重发创建或删除目录。登记重试可以返回 `created: false`。
- 旧插件返回 `404` 时提示升级电脑端插件，原有工作区选择功能仍可使用。全部接口沿用设备认证和 TLS；路径只出现在已认证请求的成功响应中，不进入错误信息和日志。

路径中的 `{id}` 只能由字母、数字、`_`、`-` 组成（最长 128 个字符），否则返回 `404`。

**历史分页**

- `limit`：本页最多包含多少条 DSH 消息，默认 50，范围 1–200。插件会过滤掉 DSH 内部注入的消息，所以返回的 `messages` 可能少于 `limit`，甚至为空，这不代表已经翻到底。**是否还有更早的消息只看 `hasMore`**。
- `cursor`：不透明的字符串，App 不要解析它。`hasMore` 为 `true` 时，把它作为下一次请求的 `before`，取更早的一页；`hasMore` 为 `false` 时为 `null`。
- 不带 `before` 时返回最新的一页。同一个会话的各页按顺序拼起来，就是完整的历史，不会重复，也不会把一次工具调用拆到两页里。
- `turns`：这一页里出现的轮次（结构见 5.4），按轮次编号排序。一轮可能跨两页：开始在更早的一页时，这一页里它没有 `startedAt`；App 把各页拿到的同一轮合并。旧插件没有这个字段。

**用量**（落地方案 B4，协议 v1 的兼容扩展）

```json
{
  "context": { "tokens": 59210, "window": 131072 },
  "total": { "uncachedInputTokens": 41000, "outputTokens": 12000, "cacheReadTokens": 138000, "cacheWriteTokens": 3000 }
}
```

- `context`：下一次请求大约要带多少 token（`tokens`），和当前模型的上下文上限（`window`）。**是估算值**，App 显示时标「约」。取自 DSH 的 `contextPressure.projectedTokens` 和 `contextWindow`；拿不到的字段省略，两项都拿不到时 `context` 为 `null`。切换模型后，上限和占用可能暂时来自不同的请求。
- `total`：整个会话累计的用量，取自 DSH 的 `tokenUsage`。四项互不重叠：`uncachedInputTokens` 是没走缓存的输入，`cacheReadTokens`、`cacheWriteTokens` 是缓存读写，`outputTokens` 是输出（含思考）。会话的输入合计是前三项之和；缓存命中率是 `cacheReadTokens ÷ (uncachedInputTokens + cacheReadTokens + cacheWriteTokens)`，分母为零时不显示。拿不到时为 `null`。
- 插件只提取上面这几项，不转发 DSH 的其他统计。拿不到的值一律省略或为 `null`，**不用 0 代替**。
- App 在打开会话、一轮结束（`turn.updated` 带 `endedAt`）和用户要看用量时读取，不轮询。
- 旧插件返回 `404`，App 不显示用量。

**计划**（落地方案 B5，协议 v1 的兼容扩展）

```json
{
  "goal": { "objective": "确认断线重连以后还能接着看当前会话", "status": "blocked", "blocked": { "code": "round-limit", "message": "Goal reached its configured limit of 1 rounds." } },
  "steps": [
    { "text": "读连接状态的代码", "status": "completed" },
    { "text": "跑单元测试", "status": "in_progress" },
    { "text": "汇报结论", "status": "pending" }
  ]
}
```

- `goal`：会话的长期目标（DSH 的 `goal`，模型用 `create_goal` 创建，用户也可以在 Desktop 上用 `/goal`）。没有目标时为 `null`。
  - `objective`：目标的描述，最多 2,000 个字符。
  - `status`：`active` 进行中、`paused` 暂停、`blocked` 受阻、`complete` 完成；DSH 以后新增的状态为 `other`。
  - `blocked`：只在受阻时有。`code` 是 DSH 的分类（例如 `round-limit` 达到了设定的轮数上限），App 认识的显示中文；`message` 是 DSH 给出的说明（多半是英文，最多 300 个字符），App 不认识 `code` 时显示它。
- `steps`：模型当前这一轮的任务清单（DSH 的 `todos`，模型用 `todo_write` 整表替换）。**DSH 在每一轮开始时清空它**，所以新一轮开始、模型还没写之前为 `null`。`text` 最多 500 个字符，最多 100 项；`status` 是 `pending` 待做、`in_progress` 进行中、`completed` 已完成。
- 插件只提取上面这几项，不转发 DSH 的其他字段（目标的 id、修订号、轮数等）。拿不到时为 `null`。
- 旧插件返回 `404`，App 不显示计划。

**另开对话**（落地方案 C1，协议 v1 的兼容扩展）

- 新会话带着原会话**第 1 到 `beforeTurn − 1` 轮**的内容，也就是 App 上「这条消息之前的内容」（这条消息属于第 `beforeTurn` 轮）。`beforeTurn` 为 1 时，得到同一工作目录下的一个空会话。插件切在第 `beforeTurn − 1` 轮的 `turn/end` 处（DSH `session/fork` 的 `atSeq`），和官方界面一样；新会话不会自动开始运行。
- 原会话有标题时，新会话的标题和 Desktop 一样在后面加编号：「修复重复通知 (1)」，已经有编号的加一。改名失败不影响分支。
- `requestId`：规则和「发消息」相同。插件 10 分钟内按它去重，重复的请求返回同一个 `sessionId`，**回执丢失后用同一个 `requestId` 重试不会分出两个会话**。
- `workspaceAttached`：新会话已经建好，但 DSH 没能把它归到原来的项目时为 `false`（DSH 的部分成功）。新会话照常可以使用，App 提示一句即可，**不要重试**（重试会再分出一个）。
- 第 `beforeTurn` 轮不存在时 `400`；会话不存在时 `404`；DSH 拒绝分支时 `502 DSH_ERROR`。
- 只分出对话历史：电脑上的文件不变，也不会新建 Git 分支。

**发消息**

- `requestId`：App 为每条消息生成一个新的 id（建议 UUID，只能由字母、数字、`_`、`-` 组成，最长 128 个字符）。因为网络问题重试同一条消息时，**必须沿用原来的 `requestId`**：插件在 10 分钟内只会把它发出一次，重复的请求直接返回成功。插件重启后这个记录会清空。
- `text`：最多 100,000 个字符。没有图片时不能为空（只有空白也算空）；带了图片时可以为空字符串。
- `images`：可选，见下方「图片」。
- `mode`：`queue`（默认）在当前任务结束后再处理；`steer` 插话，在当前任务的下一步就让模型看到。
- 会话不存在时返回 `404`。

**图片**（落地方案 C2，ADR 0014，协议 v1 的兼容扩展）

- **插件能不能发图片**：`/v1/models` 顶层的 `imageInput: true` 表示插件支持下面的 `images` 字段。旧插件没有这个字段，而且会忽略 `images`、只把文字发出去，所以**没有 `imageInput` 时 App 不让加图片**。
- **模型能不能看图**：`/v1/models` 每一项的 `images` 为 `true` 能看图、`false` 只能读文字；**没有这个字段表示不知道**（DSH 没给出，或者插件拿不到 DSH 的模型服务；旧插件也没有）。App 在当前模型 `images: false` 时不让加图片；不知道时照常可以加，发送被拒绝时再说明。
- **发送**：`images` 是数组，每项 `{ mediaType, data }`：`mediaType` 为 `image/jpeg` 或 `image/png`，`data` 是图片文件的 base64（标准字母表，带填充，不带 `data:` 前缀）。每条最多 4 张，单张解码后最多 8 MB，图片放在文字前面发给 DSH。App 先把图片缩到长边不超过 2048 像素：不透明的编成 JPEG，带透明的编成 PNG。这个接口的请求体最多 45 MB，其他接口不变。
- 格式不对、超过张数或大小时 `400 BAD_REQUEST`。DSH 认为图片已损坏时 `400 IMAGE_INVALID`；当前模型看不了图时 `400 IMAGES_NOT_SUPPORTED`，这两种情况消息都没有发出，可以修改后用新的 `requestId` 再发。
- **消息里的图片**：用户消息的 `parts` 里，图片是 `{ "type": "image", "id": "<64 位十六进制>", "mediaType": "image/png", "width": 1280, "height": 720 }`（5.2），和文字按原来的顺序排列。工具结果里的图片仍然是占位文字。
- **读图片**：`GET /v1/sessions/{id}/images/{imageId}` 返回 `200`，响应体就是图片文件，`Content-Type` 为它的 `mediaType`，带 `Cache-Control: private, max-age=31536000, immutable`（同一个 `id` 的内容永远不变）。插件只读**这个会话的消息里出现过的**图片，其他一律 `404 NOT_FOUND`，不区分「图片不存在」和「不属于这个会话」。`imageId` 不是 64 位小写十六进制时也是 `404`。
- 旧插件：`/v1/models` 没有 `images` 和 `imageInput`，消息里的图片是占位文字 `[图片]`，读图片接口返回 `404`。

插件内部通过 DSH 官方的 Remote API 实现以上接口，转换逻辑都在 `plugin/src/dsh/` 中。具体对应关系见 [调研文档](research/dsh-session-api.md) 第 4 节。**App 永远拿不到 DSH 的 cookie 或启动 token。**

host 通过各 agent 的适配器实现以上接口，只转换协议列出的操作，不向 App 转发 agent 的原生消息，也不经手 agent 的登录凭据（ADR 0017）。

## 5. 数据结构

### 5.1 会话摘要

```json
{
  "sessionId": "session-…",
  "agent": "dsh",
  "title": "修复登录页样式",
  "workspaceId": "… 或 null",
  "cwd": "/home/me/project",
  "status": "running | waiting | idle",
  "attention": [{ "attentionId": "…", "kind": "approval | question" }],
  "model": { "provider": "deepseek-official", "model": "deepseek-flash" },
  "permissionPreset": "workspace-write",
  "updatedAt": 1794107669094,
  "lastTurn": { "result": "completed | stopped | failed | interrupted | other", "endedAt": 1794107669094, "error": "…" },
  "lastReply": "两处去重已经统一，并补了一个测试。"
}
```

`title` 在会话还没有标题时为 `null`（App 显示为「新会话」）；`workspaceId` 在会话没有归入任何工作区时为 `null`。`model` 是下一条消息会使用的模型，`permissionPreset` 是当前的权限模式，读不到时都为 `null`。

`lastTurn` 是最近一轮**已经结束**的结果（字段含义同 5.4），`lastReply` 是那一轮模型最后一段回复的开头（最多 120 个字符）：插件先去掉 Markdown 标记（标题、引用、列表、任务框、代码围栏、分隔线、表格竖线，以及粗体、斜体、删除线、行内代码、链接和图片的符号，文字保留），再把换行和连续空白合成一个空格，App 直接显示。插件要读会话日志的末尾才拿得到这两项：任务结束时读一次并缓存；插件启动后只补算最近更新的 20 个会话，其余会话在下一次任务结束之前为 `null`。拿不到时为 `null`，旧插件没有这两个字段。

`thinkingLevel`（待实现）：当前的思考强度，见第 4 节「思考强度」。

`agent`（待实现）：会话属于哪个 agent，取值是 `/v1/info` 的 `agents` 中的 `id`（第 4 节「多个 agent」）。旧电脑端没有这个字段，App 当它属于唯一的 agent。

`readOnly`（待实现）：只在会话只能看、不能操作时才有，`{ reason }`。`reason` 是给人看的一句中文说明，最多 200 个字符。例如 Claude Code 的会话正在电脑的终端里使用时，手机再写进去会悄悄丢掉一支历史（[调研](research/claude-code-acp.md) 4.2）。只读会话照常可以读历史、订阅实时消息；发消息、停止、另开对话、切换模型、权限模式和思考强度返回 `409 SESSION_READ_ONLY`。App 隐藏这些入口，显示 `reason`。不再只读时，电脑端推送一条没有 `readOnly` 的 `session.updated`。

`status` 为 `waiting` 表示有未处理的审批或提问（`attention` 不为空）。会话列表按「waiting → running → idle」排序，同一状态内按 `updatedAt` 倒序。

### 5.2 消息

插件把 DSH 的原始事件转换成以下结构。App 不需要了解 DSH 的内部事件。

```json
{
  "id": "…",
  "role": "user | assistant",
  "parts": [
    { "type": "text", "text": "…" },
    { "type": "thinking", "text": "…" },
    { "type": "tool", "callId": "…", "name": "bash", "summary": "运行命令：npm test", "status": "running | done | error | rejected", "input": {…}, "output": "…（可能被截断）" }
  ],
  "createdAt": 1794107669094
}
```

- 只包含用户亲自输入的消息和模型的回复。DSH 自动注入的消息（运行时上下文、时间上下文、系统提示等）不显示。
- 用户消息中的图片是 `{ type: "image", id, mediaType, width, height }`，见第 4 节「图片」；文件用占位文字表示（`[文件：a.txt]`）。旧插件的图片是占位文字 `[图片]`。
- `thinking` 和 `tool` 在 App 中默认折叠显示。
- 工具的 `status`：`running` 还在执行；`done` 成功；`error` 失败，或者没执行完这一轮就结束了（例如被停止）；`rejected` 审批被拒绝。
- `turn`：这条消息属于第几轮（DSH 的轮次编号，从 1 开始，见 5.4）。一页开头的消息所属的轮次在更早的一页、无法确定时没有这个字段。
- 工具的 `summary` 是一行给人看的说明（例如「运行命令：npm test」「读取：src/a.js」），插件不认识的工具只显示工具名。
- 工具的 `input` 和 `output` 可能很大，插件按上限截断，并标记 `truncated: true`：`input` 中每个字符串字段最多 2,000 个字符，`output` 最多 8,000 个字符，截断处以 `…` 结尾。
- **命令的输出保留开头和末尾**（`bash`、`pwsh`，落地方案 B6）：命令的结果通常在末尾，所以超过 8,000 个字符时，插件保留开头约 1,000 个字符和末尾约 7,000 个字符（尽量切在换行处），去掉中间，标记 `truncated: true`，**末尾不加 `…`**，并带上 `omitted: { offset, chars, lines }`：`output` 的前 `offset` 个字符是开头，之后是末尾；中间去掉了 `chars` 个字符、`lines` 个换行。`offset` 和 `chars` 按 UTF-16 码元计（JavaScript 和 Kotlin 的字符串下标），切点不会落在代理对中间。旧插件没有 `omitted`，命令输出和其他工具一样保留开头。
- **DSH 自己截断过的输出**：工具结果超过 DSH 的预算（`dsh-spill-policy` 的 `maxInlineTokens`）时，DSH 按原顺序保留开头和末尾，并在最后附一段英文提示「(Omitted N bytes. Full formatted result stored at: <电脑上的路径>. …)」，完整结果存在电脑上的文件里。插件去掉这段提示（路径不发给手机），标记 `outputSaved: true`，再按上面的规则截取。两段之间 DSH 去掉了多少，插件不知道，所以 `omitted` 只说明插件自己去掉的部分。
- DSH 的内部事件和遥测事件（如 `request/header`、`session-log-*`）**不转发给 App**。

### 5.3 待处理事项（attention）

审批和提问统称「待处理事项」，用统一的 `attentionId` 标识。

```json
{
  "attentionId": "…",
  "sessionId": "…",
  "kind": "approval",
  "approval": {
    "toolName": "bash",
    "reason": "允许本次操作使用 danger-full-access 权限：…",
    "summary": "运行命令：npm install",
    "input": { "command": "npm install", "description": "…" },
    "choices": ["allow", "allow-always", "reject"]
  },
  "createdAt": 1794107669094
}
```

```json
{
  "attentionId": "…",
  "sessionId": "…",
  "kind": "question",
  "question": {
    "questions": [{ "id": "q1", "question": "用哪种方案？", "header": "选择", "options": [{ "label": "方案A", "description": "…" }], "multiSelect": false }]
  },
  "createdAt": 1794107669094
}
```

- 审批的 `reason` 优先使用中文。DSH 的审批请求里看不到要执行的命令，插件会从会话日志中找到对应的工具调用，补上 `summary` 和 `input`（截断规则同 5.2）；找不到时这两个字段不出现，App 只显示 `toolName` 和 `reason`。
- `choices`（待实现）：这个审批可以怎么回答。`allow` 只允许这一次；`reject` 拒绝；`allow-always` 允许，并且让 agent 以后遇到同类操作不再询问（写进 agent 自己的允许规则，例如 Claude Code 的「always allow」，「同类」的范围由 agent 决定）。列表一定包含 `allow` 和 `reject`。没有 `choices` 时就是这两项（DSH 插件、旧电脑端）。App 不认识的值不显示。
- `sessionId` 对子代理（subagent）发起的事项可能是子代理的 id，不在会话列表中。v1 的 App 照样显示和处理即可。

回答（`POST /v1/attention/{attentionId}/answer`）：

- 审批：`{ "decision": "allow" | "allow-always" | "reject" }`，`decision` 必须是这个审批的 `choices` 之一，否则返回 `400`。DSH 的审批**只对当前这一个请求有效**，没有 `allow-always`；想减少审批次数，要去切换权限模式。
- 提问：`{ "answers": [{ "id": "q1", "selected": ["方案A"], "custom": "可选的自由文本" }] }`。`id` 必须属于这个提问，`selected` 只能是选项中的 `label`，单选题最多选一项；每个问题至少选一项或填写 `custom`（最多 4,000 个字符）。不需要回答全部问题。
- 格式不对时返回 `400`，事项保持待处理。

如果这项事项已经在别处被处理了（例如在 Desktop 上点了批准），或者任务已经被停止，返回 `409`，错误码 `ATTENTION_RESOLVED`。从来没有出现过的 `attentionId` 返回 `404`。

两边同时处理时，只有一边生效：插件保证手机收到 `200` 时，生效的一定是手机的回答。为此插件在 DSH 接受回答后会多等约 0.3 秒，确认没有被别处抢先，所以回答接口的响应会比其他接口稍慢。

> 安装插件后，插件一直以 owner 身份连着 DSH，DSH 会认为「有人能回答审批」。没有任何窗口和手机在线时，审批会一直等待，而不是像以前那样直接失败。这正是远程处理审批需要的行为，`security.md` 中有说明。

### 5.4 轮次

用户发一条消息，DSH 处理它直到停下来，是一轮。插件从 DSH 的 `turn/start`、`turn/end` 得出：

```json
{ "turn": 3, "startedAt": 1794107669094, "endedAt": 1794107959094, "result": "completed", "error": "…", "stoppedBy": "user",
  "usage": { "totalTokens": 61234, "uncachedInputTokens": 9800, "outputTokens": 1200, "cacheReadTokens": 49800, "cacheWriteTokens": 434 } }
```

- 还在运行的轮次没有 `endedAt` 和 `result`。
- `usage`：这一轮所有模型请求（包括重试）的用量合计，按 DSH 官方界面的算法（`deriveTurnTokenUsage`）从这一轮的事件算出。`totalTokens` 是输入加输出的准确合计；`cacheReadTokens`、`cacheWriteTokens` 只在每次请求都报告了时才有。**只在这一轮已经结束、而且插件读到了它从开始到结束的全部事件时才有**；一轮跨两页、事件不完整或数字对不上时省略，不给不完整的小计。旧插件没有这个字段。
- `result`：
  - `completed`：正常结束（包括输出达到上限后结束）。**不表示需求已经完成**，App 写「本轮结束」。
  - `stopped`：被停止。`stoppedBy` 为 `user` 表示用户点了停止，`other` 是其他原因（例如父任务取消）。
  - `failed`：失败。`error` 是 DSH 给出的错误说明的开头（最多 200 个字符，多半是英文）。
  - `interrupted`：DSH 中途退出（例如崩溃、重启），重新打开会话时由 DSH 补记的结束。
  - `other`：DSH 以后新增的结束原因，App 按「本轮结束」显示。
- 插件只转发上面这些字段，DSH 原始的结束原因和错误对象不转发。

## 6. 实时流 `/v1/stream`

App 只维持**一条** WebSocket 连接，前台服务和界面共用。

### 6.0 连接

- 地址：`wss://<电脑地址>:<端口>/v1/stream`，和其他接口在同一个 HTTPS 端口上，证书指纹校验方式相同。
- 握手请求头必须带 `Authorization: Bearer <token>`。握手失败时**不升级**，直接返回 HTTP 错误（格式同第 7 节）：
  - `401 TOKEN_INVALID`：token 无效或已被撤销。App 停止重连，提示重新配对。
  - `403`：握手带了 `Origin` 头。App 不要发送 `Origin`（浏览器一定会发送，插件以此拒绝网页发起的连接）。
  - `429`：这台设备已经有 4 条连接。正常情况下 App 对每台电脑只用 1 条连接。上限留有余量，是因为手机切换网络时，旧连接要等 ping 超时（最长约 40 秒）才会被插件关闭，这期间新旧连接同时存在；同时也防止泄露的 token 无限制地占用电脑的资源。App 收到 `429` 时按退避重连，不要当成致命错误。
- 所有消息都是 JSON 文本帧。App 发送二进制帧会被断开。App 发来的单条消息最大 4 KB。
- 插件每 20 秒发送一次 WebSocket ping，App 的 WebSocket 库会自动回应 pong。连续一个周期没有回应就断开。

关闭码：

| 关闭码 | 含义 | App 的处理 |
|---|---|---|
| `4401` | 设备在电脑上被撤销 | 停止重连，提示重新配对 |
| `1013` | 电脑端暂时无法提供服务（DSH 插件：DSH 暂时不可用，关闭前会先发一条 `error`，`code` 为 `DSH_UNAVAILABLE`）。host 中单个 agent 不可用时不会断开 | 稍后重连 |
| `1008` | App 违反协议（例如发送二进制帧） | 这是 App 的 bug |
| 其他 | 网络断开、插件或 DSH 重启等 | 按退避重连 |

### 6.1 插件 → App

所有消息都带 `type` 和 `eventId`。`eventId` 每条消息唯一，App 用它来去重。

| 消息 | 内容 | 时机 |
|---|---|---|
| `hello` | `{ protocol, sessions: [会话摘要], attention: [待处理事项] }` | 连接建立后第一条消息，即当前的完整状态。在它之前发生的变化会排在它后面发送 |
| `session.updated` | `{ session: 会话摘要 }` | 会话摘要发生变化（状态、标题、模型、权限模式、待处理事项等），也用于新出现的会话。通过 `/v1/sessions/{id}/model`、`/permission-preset` 切换后会立即推送 |
| `session.removed` | `{ sessionId }` | 会话从列表中消失（被删除或归档） |
| `session.idle` | `{ sessionId, title, result? }` | 会话从运行变为空闲，并持续 8 秒（用于发出「任务结束」通知；8 秒内又开始运行就不发）。停下来是因为在等审批或提问时不发。`result` 是刚结束那一轮的结果（同 5.4），拿不到时没有这个字段 |
| `attention.requested` | `{ attention: 待处理事项 }`（结构见 5.3） | 出现新的待处理事项 |
| `attention.resolved` | `{ attentionId, sessionId, by: "this-device" \| "other" }` | 某个事项已经处理完。`other` 表示在别处处理掉了，或者任务被停止（DSH 0.2.2 不区分这两种情况）。App 收到后收起对应的界面和通知 |
| `message.upsert` | `{ sessionId, rev, message, replaces? }`（`message` 结构见 5.2） | **只对已订阅的会话发送**：新增或更新一条消息。见 6.4 |
| `message.removed` | `{ sessionId, messageId }` | **只对已订阅的会话发送**：删除一条消息（目前只用于被放弃的草稿） |
| `turn.updated` | `{ sessionId, turn }`（`turn` 结构见 5.4） | **只对已订阅的会话发送**：一轮开始或结束。同一轮的后一次推送整条替换前一次 |
| `plan.updated` | `{ sessionId, plan }`（`plan` 结构同 `/v1/sessions/{id}/plan`） | **只对已订阅的会话发送**：目标或任务清单变了（包括新一轮开始时清单被清空）。整条替换。订阅时 App 先读一次 `/v1/sessions/{id}/plan` |
| `error` | `{ code, message }` | 出错，`code` 同第 7 节 |

### 6.2 App → 插件

| 消息 | 说明 |
|---|---|
| `{ "type": "subscribe", "sessionId": "…" }` | 打开会话详情页时订阅，开始接收这个会话的 `message.upsert`。重复订阅会被忽略。一条连接最多同时订阅 20 个会话 |
| `{ "type": "unsubscribe", "sessionId": "…" }` | 离开会话详情页时取消订阅 |

格式不对的消息会收到一条 `error`（`BAD_REQUEST`），连接不断开。

前台服务**不订阅**任何会话，只接收状态和待处理事项，以节省电量和流量。

### 6.3 重连

连接断开后，App 重新连接，并重新发送 `subscribe`。插件会发送新的 `hello`，App 以它为准**覆盖**本地的状态。已订阅会话的消息由 App 调用 `/v1/sessions/{id}/messages` 重新读取最新一页来补齐。v1 不支持「从某个 cursor 之后续传」：断线一般很短，重新读一页的流量可以接受。

DSH 重启（端口会变）时插件也会重启，连接会断开；DSH 启动完成后 App 用原来的 token 重新连接即可，**不需要重新配对**。

### 6.4 消息的增量推送

订阅后，App 先用 `/v1/sessions/{id}/messages` 读取历史，再按 `message.upsert` 更新：

- 同一条消息（`message.id` 相同）可能推送多次，例如工具从 `running` 变为 `done`。App 用新内容整条替换旧内容。`rev` 对同一条消息递增，App 丢弃 `rev` 不大于已有值的推送。
- **流式输出**：模型正在输出时，插件推送一条**草稿**消息，`message.draft` 为 `true`，`id` 以 `draft:` 开头，内容随输出不断更新（大约每 0.1 秒一次）。草稿写入会话日志后，插件推送正式的消息，并带上 `replaces: "<草稿的 id>"`，App 收到后删除草稿、显示正式消息。输出被放弃时（例如重试），插件发送 `message.removed` 删除草稿。
- 订阅时模型正在输出，插件会立即推送当前的草稿。
- 草稿只是给人看的进度，不会出现在 `/v1/sessions/{id}/messages` 中。

## 7. 错误格式

```json
{ "error": { "code": "TOKEN_INVALID", "message": "人类可读的说明" } }
```

| 错误码 | HTTP 状态码 | 含义 |
|---|---|---|
| `TOKEN_INVALID` | 401 | token 无效或已被撤销 |
| `PAIRING_CODE_INVALID` | 400 | 配对码错误或已过期 |
| `PAIRING_LOCKED` | 429 | 输错次数过多，接口暂时锁定（带 `Retry-After`） |
| `PAIRING_DEVICE_LIMIT` | 409 | 已配对设备达到上限（20 台） |
| `PAIRING_LAN_ONLY` | 403 | 经中继调用了配对接口；配对只在局域网提供（1.1） |
| `ATTENTION_RESOLVED` | 409 | 这项审批或提问已经在别处处理掉了 |
| `SESSION_READ_ONLY` | 409 | 会话只读，不能操作（5.1，待实现） |
| `DSH_UNAVAILABLE` | 503 | DSH 还没启动完成，或插件暂时连不上 DSH |
| `DSH_ERROR` | 502 | DSH 拒绝了这个操作，或返回了插件无法处理的结果（`message` 中只带 DSH 的错误码，不带原始错误信息） |
| `DSH_INCOMPATIBLE` | 503 | DSH 版本不兼容 |
| `AGENT_UNAVAILABLE` | 503 | host：这个 agent 暂时不可用，例如程序没装或启动失败（待实现） |
| `AGENT_ERROR` | 502 | host：agent 拒绝了这个操作，或返回了无法处理的结果（`message` 中不带 agent 的原始错误信息，待实现） |
| `AGENT_INCOMPATIBLE` | 503 | host：agent 的版本不兼容（待实现） |
| `NOT_SUPPORTED` | 501 | 这个 agent 没有这项功能（第 4 节「多个 agent」，待实现） |
| `NOT_FOUND` | 404 | 接口不存在（也用于会话或待处理事项不存在） |
| `METHOD_NOT_ALLOWED` | 405 | 不支持该请求方法，`Allow` 响应头列出支持的方法 |
| `BAD_REQUEST` | 400 | 请求格式错误，包括缺少字段、字段格式不对、不是合法的 JSON |
| `DIRECTORY_INVALID` | 400 | 路径或目录名格式不正确、不支持的路径形式 |
| `DIRECTORY_UNAVAILABLE` | 422 | 目录不存在、不是目录、无权访问或无法读取 |
| `DIRECTORY_EXISTS` | 409 | 新目录的位置已有文件或目录，不覆盖 |
| `DIRECTORY_CREATE_FAILED` | 422 | 无法创建目录，例如父目录不可写 |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | `Content-Type` 不是 `application/json` |
| `PAYLOAD_TOO_LARGE` | 413 | 请求体过大 |
| `IMAGE_INVALID` | 400 | DSH 认为消息里的图片已损坏或不是支持的格式，消息没有发出 |
| `IMAGES_NOT_SUPPORTED` | 400 | 当前模型看不了图片，消息没有发出 |
| `INTERNAL` | 500 | 电脑端内部错误（不附带细节） |

`message` 里不得包含 token、配对码或任何路径之类的敏感信息。

## 8. 版本兼容

- App 连接后先调用 `/v1/info`，`protocol` 字段不认识时提示用户升级。
- 新增可选的字段、能力、地址类型、审批选项和错误码属于兼容扩展，不升级 `protocol`。App 遇到不认识的字段、能力和 `kind` 忽略，不认识的审批选项不显示，不认识的错误码按通用错误处理。
- 协议出现不兼容的修改时，路径前缀升级为 `/v2`。电脑端至少同时支持当前和上一个版本。
