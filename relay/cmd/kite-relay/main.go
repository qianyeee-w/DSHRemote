// kite-relay 是 Kite 的中继服务（docs/relay-protocol.md）。
//
//	kite-relay serve        运行中继（默认）
//	kite-relay token        生成一个登记 token，打印 token 和它的 SHA-256
//	kite-relay fingerprint  打印中继证书的指纹（第一次运行时会生成密钥）
//	kite-relay version
//
// 配置用命令行参数或环境变量，参数优先。
package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"kite/relay/internal/relay"
)

// version 在发布构建时用 -ldflags "-X main.version=…" 写入。
var version = "dev"

func main() {
	args := os.Args[1:]
	cmd := "serve"
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		cmd, args = args[0], args[1:]
	}
	var err error
	switch cmd {
	case "serve":
		err = serve(args)
	case "token":
		err = newToken()
	case "fingerprint":
		err = fingerprint(args)
	case "version":
		fmt.Println(version)
	default:
		err = fmt.Errorf("不认识的命令 %q（可用：serve、token、fingerprint、version）", cmd)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "kite-relay:", err)
		os.Exit(1)
	}
}

type options struct {
	domain      string
	listen      string
	publicPort  int
	dataDir     string
	tokenHashes [][32]byte
}

func parseOptions(args []string, needTokens bool) (*options, error) {
	fs := flag.NewFlagSet("kite-relay", flag.ContinueOnError)
	domain := fs.String("domain", os.Getenv("KITE_RELAY_DOMAIN"), "中继域名，例如 relay.example.com（KITE_RELAY_DOMAIN）")
	listen := fs.String("listen", envOr("KITE_RELAY_LISTEN", ":443"), "监听地址（KITE_RELAY_LISTEN）")
	publicPort := fs.String("public-port", os.Getenv("KITE_RELAY_PUBLIC_PORT"), "手机连接的对外端口，默认同监听端口（KITE_RELAY_PUBLIC_PORT）")
	dataDir := fs.String("data", envOr("KITE_RELAY_DATA", "data"), "数据目录，保存中继的密钥和证书（KITE_RELAY_DATA）")
	hashes := fs.String("token-hashes", os.Getenv("KITE_RELAY_TOKEN_HASHES"), "登记 token 的 SHA-256，十六进制，多个用逗号分隔（KITE_RELAY_TOKEN_HASHES）")
	if err := fs.Parse(args); err != nil {
		return nil, err
	}
	if fs.NArg() > 0 {
		return nil, fmt.Errorf("多余的参数 %q", fs.Args())
	}
	o := &options{listen: *listen, dataDir: *dataDir}

	d, err := normalizeDomain(*domain)
	if err != nil {
		return nil, err
	}
	o.domain = d

	_, port, err := net.SplitHostPort(o.listen)
	if err != nil {
		return nil, fmt.Errorf("监听地址 %q 格式不对，应为 host:port 或 :port", o.listen)
	}
	pp := *publicPort
	if pp == "" {
		pp = port
	}
	if o.publicPort, err = strconv.Atoi(pp); err != nil || o.publicPort < 1 || o.publicPort > 65535 {
		return nil, fmt.Errorf("对外端口 %q 不是 1–65535 的整数", pp)
	}

	if needTokens {
		for _, h := range strings.Split(*hashes, ",") {
			h = strings.TrimSpace(strings.ToLower(h))
			if h == "" {
				continue
			}
			b, err := hex.DecodeString(h)
			if err != nil || len(b) != 32 {
				return nil, errors.New("token-hashes 中有一项不是 64 位十六进制的 SHA-256（用 kite-relay token 生成）")
			}
			o.tokenHashes = append(o.tokenHashes, [32]byte(b))
		}
		if len(o.tokenHashes) == 0 {
			return nil, errors.New("至少要配置一个登记 token 的哈希（KITE_RELAY_TOKEN_HASHES，用 kite-relay token 生成）")
		}
	}
	return o, nil
}

// normalizeDomain 检查中继域名：至少两段，每段 1–63 个字母、数字或连字符，不以连字符开头或结尾。
// 总长度留出 relayId（26 个字符）和一个点的位置。
func normalizeDomain(s string) (string, error) {
	d := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(s)), ".")
	bad := fmt.Errorf("中继域名 %q 不合法（例如 relay.example.com；KITE_RELAY_DOMAIN）", s)
	if d == "" || len(d) > 253-27 {
		return "", bad
	}
	labels := strings.Split(d, ".")
	if len(labels) < 2 {
		return "", bad
	}
	for _, l := range labels {
		if l == "" || len(l) > 63 || l[0] == '-' || l[len(l)-1] == '-' {
			return "", bad
		}
		for _, c := range l {
			if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
				return "", bad
			}
		}
	}
	return d, nil
}

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func serve(args []string) error {
	o, err := parseOptions(args, true)
	if err != nil {
		return err
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	id, err := relay.LoadOrCreateIdentity(o.dataDir, o.domain, time.Now())
	if err != nil {
		return err
	}
	srv, err := relay.New(relay.Config{
		Domain:      o.domain,
		PublicPort:  o.publicPort,
		TokenHashes: o.tokenHashes,
		Identity:    id,
		Limits:      relay.DefaultLimits(),
		Logger:      log,
	})
	if err != nil {
		return err
	}
	l, err := net.Listen("tcp", o.listen)
	if err != nil {
		return fmt.Errorf("监听 %s 失败: %w", o.listen, err)
	}
	log.Info("kite-relay started", "version", version, "listen", l.Addr().String(), "domain", o.domain,
		"publicPort", o.publicPort, "tokens", len(o.tokenHashes), "fingerprint", id.Fingerprint)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	errc := make(chan error, 1)
	go func() { errc <- srv.Serve(l) }()
	select {
	case <-ctx.Done():
		log.Info("shutting down")
		srv.Close()
		return nil
	case err := <-errc:
		srv.Close()
		return err
	}
}

func newToken() error {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return err
	}
	token := base64.RawURLEncoding.EncodeToString(b)
	sum := relay.HashToken(token)
	fmt.Printf("token: %s\nsha256: %s\n\n", token, hex.EncodeToString(sum[:]))
	fmt.Println("token 写进电脑端的中继配置，只有 sha256 写进中继的 KITE_RELAY_TOKEN_HASHES。token 不要发到聊天记录或提交到仓库。")
	return nil
}

func fingerprint(args []string) error {
	o, err := parseOptions(args, false)
	if err != nil {
		return err
	}
	id, err := relay.LoadOrCreateIdentity(o.dataDir, o.domain, time.Now())
	if err != nil {
		return err
	}
	fmt.Println(id.Fingerprint)
	return nil
}
