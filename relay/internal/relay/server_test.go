package relay

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
)

const testDomain = "relay.test"

func randomToken(t *testing.T) string {
	t.Helper()
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func randomRelayID(t *testing.T) string {
	t.Helper()
	const alphabet = "abcdefghijklmnopqrstuvwxyz234567"
	b := make([]byte, 26)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	for i := range b {
		b[i] = alphabet[int(b[i])%len(alphabet)]
	}
	return string(b)
}

// pinned 返回只接受指定公钥指纹的 TLS 配置，校验方式和 App、电脑端一致：不看信任链和主机名，只比对指纹。
func pinned(serverName, fingerprint string) *tls.Config {
	return pinnedFunc(serverName, func() string { return fingerprint })
}

func pinnedFunc(serverName string, fingerprint func() string) *tls.Config {
	return &tls.Config{
		ServerName:         serverName,
		MinVersion:         tls.VersionTLS12,
		InsecureSkipVerify: true, //nolint:gosec // 下面的 VerifyConnection 按指纹校验
		VerifyConnection: func(cs tls.ConnectionState) error {
			if len(cs.PeerCertificates) == 0 || Fingerprint(cs.PeerCertificates[0]) != fingerprint() {
				return errors.New("fingerprint mismatch")
			}
			return nil
		},
	}
}

type testRelay struct {
	t      *testing.T
	addr   string
	srv    *Server
	id     *Identity
	tokens []string // 配置在中继里的两个 token
}

// testLogger 只在 go test -v 时输出中继的日志。
func testLogger() *slog.Logger {
	if !testing.Verbose() {
		return slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

func startRelay(t *testing.T, mod func(*Limits)) *testRelay {
	t.Helper()
	limits := DefaultLimits()
	limits.RatePerSecond, limits.RateBurst = 1000, 1000
	if mod != nil {
		mod(&limits)
	}
	id, err := LoadOrCreateIdentity(t.TempDir(), testDomain, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	tokens := []string{randomToken(t), randomToken(t)}
	srv, err := New(Config{
		Domain: testDomain, PublicPort: 443, Identity: id, Limits: limits,
		TokenHashes: [][32]byte{HashToken(tokens[0]), HashToken(tokens[1])},
		Logger:      testLogger(),
	})
	if err != nil {
		t.Fatal(err)
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go srv.Serve(l)
	t.Cleanup(func() { srv.Close() })
	return &testRelay{t: t, addr: l.Addr().String(), srv: srv, id: id, tokens: tokens}
}

// wsDial 以电脑端的身份连接中继的 WSS 接口（SNI 为中继域名，按中继的指纹校验）。
func (r *testRelay) wsDial(path string, header http.Header) (*websocket.Conn, *http.Response, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	client := &http.Client{Transport: &http.Transport{
		DialTLSContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			d := tls.Dialer{Config: pinned(testDomain, r.id.Fingerprint)}
			return d.DialContext(ctx, "tcp", r.addr)
		},
	}}
	return websocket.Dial(ctx, "wss://"+testDomain+path, &websocket.DialOptions{HTTPClient: client, HTTPHeader: header})
}

func auth(token string) http.Header { return http.Header{"Authorization": {"Bearer " + token}} }

// fakePC 模拟电脑端：一条控制连接，收到 incoming 后（如果 echo 打开）开数据连接，在上面用自己的证书跑 TLS 回声服务。
type fakePC struct {
	t        *testing.T
	r        *testRelay
	ctrl     *websocket.Conn
	token    string
	id       *Identity
	incoming chan string
	closed   chan error
	echo     bool
}

func (r *testRelay) connectPC(token, relayID string, echo bool) (*fakePC, message) {
	r.t.Helper()
	c, _, err := r.wsDial("/v1/host", auth(token))
	if err != nil {
		r.t.Fatal(err)
	}
	send(r.t, c, map[string]any{"type": "register", "v": 1, "relayId": relayID})
	reply := recv(r.t, c)
	pcID, err := LoadOrCreateIdentity(r.t.TempDir(), "pc.local", time.Now())
	if err != nil {
		r.t.Fatal(err)
	}
	pc := &fakePC{t: r.t, r: r, ctrl: c, token: token, id: pcID, incoming: make(chan string, 32), closed: make(chan error, 1), echo: echo}
	if reply.Type != "registered" {
		return pc, reply
	}
	go func() {
		for {
			_, data, err := c.Read(context.Background())
			if err != nil {
				pc.closed <- err
				return
			}
			var m message
			_ = json.Unmarshal(data, &m)
			if m.Type == "incoming" {
				if pc.echo {
					go pc.serveEcho(m.ConnID)
				} else {
					pc.incoming <- m.ConnID
				}
			}
		}
	}()
	return pc, reply
}

func (pc *fakePC) openData(connID, token string) (net.Conn, *http.Response, error) {
	c, resp, err := pc.r.wsDial("/v1/conn/"+connID, auth(token))
	if err != nil {
		return nil, resp, err
	}
	return websocket.NetConn(context.Background(), c, websocket.MessageBinary), resp, nil
}

func (pc *fakePC) serveEcho(connID string) {
	data, _, err := pc.openData(connID, pc.token)
	if err != nil {
		return
	}
	conn := tls.Server(data, &tls.Config{Certificates: []tls.Certificate{pc.id.Cert}, MinVersion: tls.VersionTLS12})
	defer conn.Close()
	sc := bufio.NewScanner(conn)
	sc.Buffer(nil, 1<<20)
	for sc.Scan() {
		if _, err := fmt.Fprintf(conn, "echo:%s\n", sc.Text()); err != nil {
			return
		}
	}
}

func (pc *fakePC) closeStatus(timeout time.Duration) websocket.StatusCode {
	pc.t.Helper()
	select {
	case err := <-pc.closed:
		return websocket.CloseStatus(err)
	case <-time.After(timeout):
		pc.t.Fatal("控制连接没有关闭")
		return 0
	}
}

func send(t *testing.T, c *websocket.Conn, v any) {
	t.Helper()
	data, _ := json.Marshal(v)
	if err := c.Write(context.Background(), websocket.MessageText, data); err != nil {
		t.Fatal(err)
	}
}

func recv(t *testing.T, c *websocket.Conn) message {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, data, err := c.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var m message
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

// phone 以手机的身份连接 <relayId>.<中继域名>，按 fingerprint 校验对方证书。
func (r *testRelay) phone(relayID, fingerprint string) (*tls.Conn, error) {
	raw, err := net.DialTimeout("tcp", r.addr, 5*time.Second)
	if err != nil {
		return nil, err
	}
	conn := tls.Client(raw, pinned(relayID+"."+testDomain, fingerprint))
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	if err := conn.Handshake(); err != nil {
		raw.Close()
		return nil, err
	}
	return conn, nil
}

func roundTrip(t *testing.T, conn *tls.Conn, text string) {
	t.Helper()
	if _, err := fmt.Fprintf(conn, "%s\n", text); err != nil {
		t.Fatal(err)
	}
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	if line != "echo:"+text+"\n" {
		t.Fatalf("got %q", line)
	}
}

func TestEndToEnd(t *testing.T) {
	r := startRelay(t, nil)
	relayID := randomRelayID(t)
	pc, reply := r.connectPC(r.tokens[0], relayID, true)
	if reply.Type != "registered" || reply.V != 1 || reply.RelayID != relayID ||
		reply.Host != relayID+"."+testDomain || reply.Port != 443 {
		t.Fatalf("registered = %+v", reply)
	}

	// 手机和电脑之间直接完成 TLS：手机按电脑的指纹校验，能通
	conn, err := r.phone(relayID, pc.id.Fingerprint)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	roundTrip(t, conn, "hello")
	roundTrip(t, conn, strings.Repeat("x", 100_000)) // 大于一帧，测试分帧转发

	// 中继自己的证书不是电脑的证书：手机如果固定的是中继的指纹，握手失败。说明中继不是 TLS 的终点
	if c, err := r.phone(relayID, r.id.Fingerprint); err == nil {
		c.Close()
		t.Fatal("中继不应该能完成手机的 TLS 握手")
	}
}

// 反向用例（ADR 0016）：SNI 不对、没有登记的 relayId，中继都直接关闭连接。
func TestPhoneRejected(t *testing.T) {
	r := startRelay(t, nil)
	pc, _ := r.connectPC(r.tokens[0], randomRelayID(t), true)

	for name, sni := range map[string]string{
		"未登记的 relayId": randomRelayID(t) + "." + testDomain,
		"relayId 格式不对": "UPPER." + testDomain,
		"别的域名":         "abc.example.com",
		"多一级":          "a." + randomRelayID(t) + "." + testDomain,
		"没有 SNI":       "127.0.0.1",
	} {
		raw, err := net.Dial("tcp", r.addr)
		if err != nil {
			t.Fatal(err)
		}
		conn := tls.Client(raw, pinned(sni, pc.id.Fingerprint))
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		if err := conn.Handshake(); err == nil {
			t.Errorf("%s: 握手不应该成功", name)
		} else if errors.Is(err, context.DeadlineExceeded) || strings.Contains(err.Error(), "timeout") {
			t.Errorf("%s: 中继应该立刻关闭，而不是等超时: %v", name, err)
		}
		raw.Close()
	}

	// 不是 TLS
	raw, _ := net.Dial("tcp", r.addr)
	defer raw.Close()
	fmt.Fprint(raw, "GET / HTTP/1.1\r\nHost: x\r\n\r\n")
	_ = raw.SetReadDeadline(time.Now().Add(5 * time.Second))
	if n, err := raw.Read(make([]byte, 1)); n != 0 || !(errors.Is(err, io.EOF) || errors.Is(err, syscall.ECONNRESET)) {
		t.Fatalf("应该直接关闭: %d %v", n, err)
	}
}

// 反向用例（ADR 0016）：没有 token、token 错误、带 Origin 都不能登记；失败多次后被暂时拒绝。
func TestAuth(t *testing.T) {
	r := startRelay(t, func(l *Limits) { l.AuthFailures = 4 })
	for name, h := range map[string]http.Header{
		"没有 token":  {},
		"token 错误":  auth(randomToken(t)),
		"格式不对":      {"Authorization": {"Bearer short"}},
		"不是 Bearer": {"Authorization": {"Basic " + r.tokens[0]}},
	} {
		_, resp, err := r.wsDial("/v1/host", h)
		if err == nil || resp == nil || resp.StatusCode != http.StatusUnauthorized || resp.Header.Get("WWW-Authenticate") != "Bearer" {
			t.Fatalf("%s: 应该 401，得到 %v %v", name, resp, err)
		}
	}
	// 失败 4 次后锁定：正确的 token 也返回 429，控制接口和数据接口都一样
	for _, path := range []string{"/v1/host", "/v1/conn/abc"} {
		_, resp, _ := r.wsDial(path, auth(r.tokens[0]))
		if resp == nil || resp.StatusCode != http.StatusTooManyRequests || resp.Header.Get("Retry-After") == "" {
			t.Fatalf("%s: 锁定期间应该 429: %v", path, resp)
		}
	}
}

func TestOriginRejected(t *testing.T) {
	r := startRelay(t, nil)
	h := auth(r.tokens[0])
	h.Set("Origin", "https://evil.example")
	if _, resp, _ := r.wsDial("/v1/host", h); resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("带 Origin 应该 403: %v", resp)
	}
}

func TestRegisterValidation(t *testing.T) {
	r := startRelay(t, func(l *Limits) { l.RegisterTimeout = 300 * time.Millisecond })
	cases := []struct {
		name   string
		msg    any
		code   string
		status websocket.StatusCode
	}{
		{"relayId 格式不对", map[string]any{"type": "register", "v": 1, "relayId": "ABC"}, "RELAY_ID_INVALID", closeBadMessage},
		{"先发了别的消息", map[string]any{"type": "hello"}, "BAD_MESSAGE", closeBadMessage},
		{"不是 JSON", "not json", "BAD_MESSAGE", closeBadMessage},
		{"版本太低", map[string]any{"type": "register", "v": 0, "relayId": randomRelayID(t)}, "VERSION_UNSUPPORTED", closeVersionUnsupported},
		{"超时没有登记", nil, "BAD_MESSAGE", closeBadMessage},
	}
	for _, c := range cases {
		ws, _, err := r.wsDial("/v1/host", auth(r.tokens[0]))
		if err != nil {
			t.Fatal(err)
		}
		switch m := c.msg.(type) {
		case nil:
		case string:
			_ = ws.Write(context.Background(), websocket.MessageText, []byte(m))
		default:
			send(t, ws, m)
		}
		got := recv(t, ws)
		if got.Type != "error" || got.Code != c.code {
			t.Errorf("%s: got %+v", c.name, got)
		}
		_, _, err = ws.Read(context.Background())
		if s := websocket.CloseStatus(err); s != c.status {
			t.Errorf("%s: 关闭码 %d，应为 %d", c.name, s, c.status)
		}
	}

	// 更高的版本：中继回复它选用的 1；登记后不认识的消息忽略，重复登记是 BAD_MESSAGE
	ws, _, err := r.wsDial("/v1/host", auth(r.tokens[0]))
	if err != nil {
		t.Fatal(err)
	}
	id := randomRelayID(t)
	send(t, ws, map[string]any{"type": "register", "v": 7, "relayId": id, "future": true})
	if got := recv(t, ws); got.Type != "registered" || got.V != 1 {
		t.Fatalf("got %+v", got)
	}
	send(t, ws, map[string]any{"type": "something-new"})
	send(t, ws, map[string]any{"type": "register", "v": 1, "relayId": id})
	if got := recv(t, ws); got.Code != "BAD_MESSAGE" {
		t.Fatalf("重复登记: got %+v", got)
	}
}

// 反向用例（ADR 0016）：别的 token 抢不走已经登记的 relayId。
func TestRelayIDTaken(t *testing.T) {
	r := startRelay(t, nil)
	relayID := randomRelayID(t)
	pc, _ := r.connectPC(r.tokens[0], relayID, true)

	_, reply := r.connectPC(r.tokens[1], relayID, true)
	if reply.Type != "error" || reply.Code != "RELAY_ID_TAKEN" {
		t.Fatalf("got %+v", reply)
	}
	// 原来的电脑不受影响
	conn, err := r.phone(relayID, pc.id.Fingerprint)
	if err != nil {
		t.Fatal(err)
	}
	roundTrip(t, conn, "still mine")
	conn.Close()
}

func TestReplacedBySameToken(t *testing.T) {
	r := startRelay(t, nil)
	relayID := randomRelayID(t)
	old, _ := r.connectPC(r.tokens[0], relayID, false)

	// 手机连进来、旧连接不响应，这时同一台电脑重新登记：等待中的连接转给新连接，握手用新电脑的证书完成
	fresh := make(chan string, 1)
	go func() {
		<-old.incoming
		pc, _ := r.connectPC(r.tokens[0], relayID, true)
		fresh <- pc.id.Fingerprint
	}()
	raw, err := net.Dial("tcp", r.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	conn := tls.Client(raw, pinnedFunc(relayID+"."+testDomain, func() string { return <-fresh }))
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	roundTrip(t, conn, "moved")

	if s := old.closeStatus(5 * time.Second); s != closeReplaced {
		t.Fatalf("旧连接的关闭码 %d，应为 4000", s)
	}
}

func TestDialBackTimeout(t *testing.T) {
	r := startRelay(t, func(l *Limits) { l.DialBackTimeout = 200 * time.Millisecond })
	relayID := randomRelayID(t)
	pc, _ := r.connectPC(r.tokens[0], relayID, false)

	start := time.Now()
	if _, err := r.phone(relayID, pc.id.Fingerprint); err == nil {
		t.Fatal("电脑没有打开数据连接，握手不应该成功")
	}
	if time.Since(start) > 3*time.Second {
		t.Fatal("应该在 DialBackTimeout 之后关闭")
	}
	// 超时后 connId 作废
	connID := <-pc.incoming
	if _, resp, err := pc.openData(connID, pc.token); err == nil || resp == nil || resp.StatusCode != http.StatusNotFound {
		t.Fatalf("过期的 connId 应该 404: %v %v", resp, err)
	}
}

// 数据连接的 token 必须和登记的相同；connId 只能用一次。
func TestDataConnAuth(t *testing.T) {
	r := startRelay(t, nil)
	relayID := randomRelayID(t)
	pc, _ := r.connectPC(r.tokens[0], relayID, false)

	go func() { _, _ = r.phone(relayID, pc.id.Fingerprint) }()
	connID := <-pc.incoming

	if _, resp, err := pc.openData(connID, r.tokens[1]); err == nil || resp == nil || resp.StatusCode != http.StatusNotFound {
		t.Fatalf("别的 token 应该 404: %v %v", resp, err)
	}
	data, _, err := pc.openData(connID, pc.token)
	if err != nil {
		t.Fatalf("正确的 token 应该能用（上一次 404 不能消耗 connId）: %v", err)
	}
	defer data.Close()
	if _, resp, err := pc.openData(connID, pc.token); err == nil || resp == nil || resp.StatusCode != http.StatusNotFound {
		t.Fatalf("connId 用过以后应该 404: %v %v", resp, err)
	}
	if _, resp, err := pc.openData("unknown", pc.token); err == nil || resp == nil || resp.StatusCode != http.StatusNotFound {
		t.Fatalf("不存在的 connId 应该 404: %v %v", resp, err)
	}
}

func TestLimits(t *testing.T) {
	r := startRelay(t, func(l *Limits) { l.MaxHosts = 1; l.MaxConnsPerHost = 1 })
	relayID := randomRelayID(t)
	pc, _ := r.connectPC(r.tokens[0], relayID, false)

	if _, reply := r.connectPC(r.tokens[0], randomRelayID(t), false); reply.Code != "HOST_LIMIT" {
		t.Fatalf("在线电脑数到上限: got %+v", reply)
	}

	// 第一条手机连接在等数据连接，第二条立刻被关闭
	go func() { _, _ = r.phone(relayID, pc.id.Fingerprint) }()
	<-pc.incoming
	start := time.Now()
	if _, err := r.phone(relayID, pc.id.Fingerprint); err == nil {
		t.Fatal("超过每台电脑的连接上限，应该被关闭")
	}
	if time.Since(start) > 2*time.Second {
		t.Fatal("应该立刻关闭，而不是等超时")
	}
}

func TestHostGoneDropsPending(t *testing.T) {
	r := startRelay(t, nil)
	relayID := randomRelayID(t)
	pc, _ := r.connectPC(r.tokens[0], relayID, false)

	errc := make(chan error, 1)
	go func() {
		_, err := r.phone(relayID, pc.id.Fingerprint)
		errc <- err
	}()
	<-pc.incoming
	pc.ctrl.CloseNow()
	select {
	case err := <-errc:
		if err == nil {
			t.Fatal("电脑下线后，等待中的手机连接应该被关闭")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("电脑下线后，等待中的手机连接没有被关闭")
	}
	// relayId 立即释放，别的 token 可以登记
	if _, reply := r.connectPC(r.tokens[1], relayID, false); reply.Type != "registered" {
		t.Fatalf("got %+v", reply)
	}
}

func TestPhoneRateLimit(t *testing.T) {
	r := startRelay(t, func(l *Limits) { l.RatePerSecond = 0.001; l.RateBurst = 2 })
	for i := 0; i < 2; i++ {
		c, err := net.Dial("tcp", r.addr)
		if err != nil {
			t.Fatal(err)
		}
		c.Close()
	}
	c, err := net.Dial("tcp", r.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := c.Read(make([]byte, 1)); !errors.Is(err, io.EOF) {
		t.Fatalf("超过速率的连接应该被立刻关闭: %v", err)
	}
}

func TestControlCertIsRelayCert(t *testing.T) {
	r := startRelay(t, nil)
	// 电脑端按中继指纹校验：指纹不对时连不上控制接口
	client := &http.Client{Transport: &http.Transport{
		DialTLSContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			d := tls.Dialer{Config: pinned(testDomain, "wrong")}
			return d.DialContext(ctx, "tcp", r.addr)
		},
	}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, _, err := websocket.Dial(ctx, "wss://"+testDomain+"/v1/host", &websocket.DialOptions{HTTPClient: client, HTTPHeader: auth(r.tokens[0])}); err == nil {
		t.Fatal("指纹不对时应该连不上")
	}
	// 证书是给中继域名的
	conn, err := tls.Dial("tcp", r.addr, pinned(testDomain, r.id.Fingerprint))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	leaf := conn.ConnectionState().PeerCertificates[0]
	if err := leaf.VerifyHostname(testDomain); err != nil {
		t.Fatal(err)
	}
}
