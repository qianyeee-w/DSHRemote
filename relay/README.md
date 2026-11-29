# 部署 Kite 中继

中继让手机离开家里的 Wi-Fi 也能连上电脑。它部署在你自己的一台有公网 IP 的服务器（VPS）上，**只转发加密后的字节**：手机和电脑之间的 TLS 直接完成，中继看不到会话内容，也拿不到设备 token（[ADR 0016](../docs/decisions/0016-relay-transport.md)、[security.md「中继」](../docs/security.md)）。

> 电脑端（DSH 插件）和 App 都已支持中继：手机在局域网里连上电脑后会记下中继地址，离开局域网时自动经中继连接（局域网优先）。

## 需要准备

- 一台有公网 IP 的 Linux 服务器，装好 Docker（含 `docker compose`）。选离你近的机房（例如香港），延迟低一些。
- 一个域名，下文用 `relay.example.com` 代替。在 DNS 里加两条记录，都指向服务器的公网 IP：

  | 类型 | 主机记录 | 值 |
  |---|---|---|
  | A | `relay` | 服务器 IP |
  | A | `*.relay` | 服务器 IP |

  第二条是泛域名：每台电脑在中继上有一个自己的子域名 `<relayId>.relay.example.com`。

- 防火墙（云服务商的安全组和服务器自己的）放行 TCP 443。
- 中国大陆的服务器用域名在 80/443 端口提供服务需要备案。不想备案可以用境外服务器，或者换一个对外端口（见下文「换端口」）。

## 部署

```sh
# 1. 把仓库里的 relay/ 目录复制到服务器上，进入它
cd relay
cp compose.example.yaml compose.yaml

# 2. 生成登记 token（每台电脑一个）
docker compose run --rm kite-relay token
#   token: …        ← 以后填进电脑端的中继配置，只在这里出现一次，自己保存好
#   sha256: …       ← 填进 compose.yaml 的 KITE_RELAY_TOKEN_HASHES
```

3. 编辑 `compose.yaml`：`KITE_RELAY_DOMAIN` 改成你的域名，`KITE_RELAY_TOKEN_HASHES` 填上一步的 sha256（多台电脑用逗号分隔）。
4. 启动并查看中继证书的指纹：

```sh
docker compose up -d --build
docker compose logs kite-relay | grep fingerprint
#   … msg="kite-relay started" … fingerprint=onRXnIKST6CoT_Aqk15z8HpQgWkqcKhyzgEVVJ8pn14
```

然后在电脑上打开 Kite 的本机配对页（`http://127.0.0.1:3191/`），在「中继」一栏填三项：中继地址 `wss://relay.example.com`（换了端口就写上端口）、中继指纹（上面的 `fingerprint`）、登记 token，点「保存并连接」。状态变成「已连接」，下面会显示手机连接的地址 `<relayId>.relay.example.com`。

手机不用重新配对：App 在局域网里连上电脑时会自动拿到中继地址。

## 安全须知

- **token 是机密**：不要发到聊天记录里、不要提交到仓库。中继的配置里只有它的 sha256，服务器被入侵也拿不到 token。
- token 泄露的后果：别人能在你的中继上登记电脑、占用带宽，但**连不上你的电脑或手机**。处理方法：生成一个新的 token，把 `KITE_RELAY_TOKEN_HASHES` 里的旧哈希换掉，`docker compose up -d`，再改电脑端的配置。
- 中继能看到的只有元数据：手机和电脑的 IP、连接时间、流量大小。日志里也只有这些，不记录 token 和内容。
- 指纹不是机密。它保证电脑连的是你的中继，而不是别人伪造的。

## 日常维护

| 操作 | 命令 |
|---|---|
| 看日志 | `docker compose logs -f kite-relay` |
| 升级 | 更新 `relay/` 目录后 `docker compose up -d --build`。数据卷保留，指纹不变 |
| 重启 | `docker compose restart kite-relay`。电脑端会自动重连 |
| 看指纹 | `docker compose run --rm kite-relay fingerprint` |
| 加一台电脑 | 再生成一个 token，把它的 sha256 用逗号加到 `KITE_RELAY_TOKEN_HASHES` 后面，`docker compose up -d` |

**不要删除数据卷 `kite-relay-data`**：里面是中继的私钥。删掉后会生成新的密钥，指纹变了，所有电脑端都要改配置。

## 换端口

443 被占用或者不想用 443 时，把 `compose.yaml` 中的 `"443:8443"` 改成 `"8443:8443"`，并设置 `KITE_RELAY_PUBLIC_PORT: "8443"`（手机会连这个端口），防火墙放行同一个端口。

## 不用 Docker

```sh
cd relay
CGO_ENABLED=0 go build -trimpath -o kite-relay ./cmd/kite-relay   # 需要 Go 1.27
./kite-relay token
KITE_RELAY_DOMAIN=relay.example.com KITE_RELAY_TOKEN_HASHES=<sha256> KITE_RELAY_DATA=/var/lib/kite-relay ./kite-relay serve
```

监听 443 需要 root 或 `CAP_NET_BIND_SERVICE`（`sudo setcap cap_net_bind_service=+ep kite-relay`）。所有参数也可以用命令行给出，见 `./kite-relay serve -h`。
