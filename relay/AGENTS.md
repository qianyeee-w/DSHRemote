# relay — 中继服务

用户自己部署在 VPS 上的中继（ADR 0016）：按 TLS 握手中的 SNI 把手机的连接原样转给登记过的电脑端，**不解密、不存储**。和电脑端之间的接口见 [`docs/relay-protocol.md`](../docs/relay-protocol.md)（单一事实来源），部署说明见 [`README.md`](README.md)。

Go，标准库 + `github.com/coder/websocket`。动手前先读根目录的 `AGENTS.md`。

## 命令

在 `relay/` 下运行。Go 版本见 `go.mod`（开发机上装在 `~/.local/go`，用前 `export PATH=$HOME/.local/go/bin:$PATH`）。

```sh
gofmt -l .                     # 有输出就是没格式化，用 gofmt -w . 修
go vet ./...
go test -count=1 ./...         # 单元测试和端到端测试（真实的 TLS 和 WebSocket，监听 127.0.0.1 的随机端口）
go test -race -count=1 ./...   # 需要 cgo（gcc）；开发机上没有 gcc 时只在 CI 上跑
go test -run '^$' -fuzz FuzzRead -fuzztime 30s ./internal/sni   # 改了 SNI 解析时必须跑
docker build -t kite-relay .   # 镜像
```

提交前前三项必须通过；CI（`.github/workflows/relay.yml`）会跑全部。

## 目录

```
relay/
├── cmd/kite-relay/     # 命令行：serve / token / fingerprint / version，参数和环境变量
├── internal/sni/       # 从 ClientHello 读出 SNI（不终结 TLS），带 fuzz 测试
├── internal/relay/
│   ├── server.go       # 监听、按 SNI 分流、控制连接（/v1/host）、数据连接（/v1/conn/{connId}）、双向转发
│   ├── hub.go          # 在线的电脑和等待中的手机连接（只在内存中）、relayId 的归属
│   ├── limits.go       # 限制和超时、登记 token 的比较、按 IP 的限速和认证失败锁定
│   └── cert.go         # 中继自己的自签名证书和指纹（电脑端按指纹固定）
├── Dockerfile          # 多阶段构建，最终镜像 FROM scratch，非 root
└── compose.example.yaml
```

## 约定

- **中继不需要被信任**：不得在中继上终结手机的 TLS、解析或记录转发的内容。手机连接只读 ClientHello 取 SNI，读到的字节原样补发给电脑端。
- 接口有变化先改 `docs/relay-protocol.md`，再改中继和电脑端两边。控制消息带 `type`，不认识的类型和字段忽略。
- **日志**（relay-protocol.md 第 7 节）：不记录 token、token 的哈希、`connId` 和转发的内容；`relayId` 只记前 6 位（`shortID`）。错误信息同样不带这些。
- 登记 token 只存 SHA-256，用恒定时间比较（`limits.go`）。
- 所有限制都在 `Limits` 里，默认值和 relay-protocol.md 第 6 节一致；测试里调小，不要在别处写死时间和数量。
- 不能给 coder/websocket 的 `Read` 设超时：ctx 到期时它会直接关闭连接。需要超时的地方用 timer（见 `serveControl`）。
- 安全相关的逻辑必须有反向测试：SNI 不对或未登记时关闭、token 错误不能登记、别的 token 抢不走 relayId、数据连接的 token 必须和登记的一致、connId 只能用一次。
- 运行时依赖只有 `coder/websocket`。加别的依赖先说明理由。
