// Package relay 是 Kite 的中继：按 SNI 把手机的 TLS 连接原样转给登记过的电脑端，不解密。
// 协议见 docs/relay-protocol.md，设计依据见 docs/decisions/0016-relay-transport.md。
package relay

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"kite/relay/internal/sni"
)

// Config 是中继的运行配置。
type Config struct {
	Domain      string // 中继域名，小写，不带末尾的点
	PublicPort  int    // 手机连接的对外端口，写进 registered 消息
	TokenHashes [][32]byte
	Identity    *Identity
	Limits      Limits
	Logger      *slog.Logger
}

// Server 是一个中继实例。
type Server struct {
	cfg    Config
	log    *slog.Logger
	tokens tokens
	hub    *hub
	rate   *rateLimiter
	auth   *authLimiter

	ctx    context.Context
	cancel context.CancelFunc
	ctrl   *chanListener // SNI 为中继域名的连接，交给 HTTPS 服务
	http   *http.Server

	mu        sync.Mutex
	listeners []net.Listener
	controls  map[*websocket.Conn]struct{}
	wg        sync.WaitGroup
}

// New 创建中继。
func New(cfg Config) (*Server, error) {
	if cfg.Domain == "" || cfg.Identity == nil || len(cfg.TokenHashes) == 0 || cfg.PublicPort <= 0 {
		return nil, errors.New("relay: 配置不完整")
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &Server{
		cfg:      cfg,
		log:      cfg.Logger,
		tokens:   tokens{hashes: cfg.TokenHashes},
		hub:      newHub(cfg.Limits),
		rate:     newRateLimiter(cfg.Limits.RatePerSecond, cfg.Limits.RateBurst, time.Now),
		auth:     newAuthLimiter(cfg.Limits.AuthFailures, cfg.Limits.AuthWindow, time.Now),
		ctx:      ctx,
		cancel:   cancel,
		ctrl:     newChanListener(),
		controls: map[*websocket.Conn]struct{}{},
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/host", s.handleHost)
	mux.HandleFunc("GET /v1/conn/{connID}", s.handleConn)
	s.http = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
		MaxHeaderBytes:    8 * 1024,
		ErrorLog:          slog.NewLogLogger(cfg.Logger.Handler(), slog.LevelDebug),
		BaseContext:       func(net.Listener) context.Context { return ctx },
	}
	tlsConf := &tls.Config{
		Certificates: []tls.Certificate{cfg.Identity.Cert},
		MinVersion:   tls.VersionTLS12,
		NextProtos:   []string{"http/1.1"},
	}
	s.wg.Add(2)
	go func() {
		defer s.wg.Done()
		_ = s.http.Serve(tls.NewListener(s.ctrl, tlsConf))
	}()
	go func() {
		defer s.wg.Done()
		t := time.NewTicker(time.Minute)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				s.rate.sweep()
				s.auth.sweep()
			}
		}
	}()
	return s, nil
}

// Serve 在 l 上接受连接，直到 l 被关闭。
func (s *Server) Serve(l net.Listener) error {
	s.mu.Lock()
	if s.ctx.Err() != nil {
		s.mu.Unlock()
		return net.ErrClosed
	}
	s.listeners = append(s.listeners, l)
	s.mu.Unlock()
	for {
		conn, err := l.Accept()
		if err != nil {
			if s.ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return nil
			}
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				time.Sleep(50 * time.Millisecond)
				continue
			}
			return err
		}
		if !s.rate.allow(remoteIP(conn.RemoteAddr())) {
			conn.Close()
			continue
		}
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			s.route(conn)
		}()
	}
}

// Close 关闭所有监听和控制连接（控制连接以 1001 关闭，电脑端会重连）。
func (s *Server) Close() error {
	s.mu.Lock()
	s.cancel()
	for _, l := range s.listeners {
		l.Close()
	}
	for c := range s.controls {
		go c.Close(websocket.StatusGoingAway, "relay shutting down")
	}
	s.mu.Unlock()
	s.ctrl.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = s.http.Shutdown(ctx)
	s.http.Close()
	s.wg.Wait()
	return nil
}

// route 读出 SNI，按 docs/relay-protocol.md 第 1 节分流。
func (s *Server) route(conn net.Conn) {
	_ = conn.SetReadDeadline(time.Now().Add(s.cfg.Limits.HelloTimeout))
	name, raw, err := sni.Read(conn)
	if err != nil {
		conn.Close()
		return
	}
	_ = conn.SetReadDeadline(time.Time{})
	switch {
	case name == s.cfg.Domain:
		if !s.ctrl.push(&prefixConn{Conn: conn, prefix: raw}) {
			conn.Close()
		}
	case strings.HasSuffix(name, "."+s.cfg.Domain):
		relayID := strings.TrimSuffix(name, "."+s.cfg.Domain)
		if !validRelayID(relayID) {
			conn.Close()
			return
		}
		s.forwardPhone(conn, relayID, raw)
	default:
		conn.Close()
	}
}

// forwardPhone 通知电脑，等它打开数据连接，然后双向转发。
func (s *Server) forwardPhone(phone net.Conn, relayID string, hello []byte) {
	defer phone.Close()
	p, err := s.hub.open(relayID)
	if err != nil {
		if errors.Is(err, errConnLimit) {
			s.log.Info("phone rejected: too many connections", "relay", shortID(relayID))
		}
		return
	}
	defer s.hub.release(p)

	timer := time.NewTimer(s.cfg.Limits.DialBackTimeout)
	defer timer.Stop()
	var data net.Conn
	select {
	case data = <-p.ready:
	case <-p.dropped:
		return
	case <-s.ctx.Done():
		return
	case <-timer.C:
		if s.hub.expire(p) {
			s.log.Info("phone dropped: host did not dial back", "relay", shortID(relayID))
			return
		}
		data = <-p.ready // 数据连接恰好在超时的同时取走了它
	}
	defer data.Close()

	start := time.Now()
	if _, err := data.Write(hello); err != nil {
		return
	}
	up, down := pipe(phone, data)
	s.log.Info("phone closed", "relay", shortID(relayID), "ip", remoteIP(phone.RemoteAddr()),
		"seconds", int(time.Since(start).Seconds()), "up", up+int64(len(hello)), "down", down)
}

// pipe 双向复制，任意一边结束就关闭两边。返回 a→b 和 b→a 的字节数。
func pipe(a, b net.Conn) (ab, ba int64) {
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		ab, _ = io.Copy(b, a)
		a.Close()
		b.Close()
	}()
	go func() {
		defer wg.Done()
		ba, _ = io.Copy(a, b)
		a.Close()
		b.Close()
	}()
	wg.Wait()
	return ab, ba
}

// authenticate 处理第 3 节的认证。失败时已经写好响应，返回 ok=false。
func (s *Server) authenticate(w http.ResponseWriter, r *http.Request, endpoint string) (hash [32]byte, ok bool) {
	ip := remoteIP(addrOf(r.RemoteAddr))
	if r.Header.Get("Origin") != "" {
		http.Error(w, "forbidden", http.StatusForbidden)
		return hash, false
	}
	if s.auth.blocked(ip) {
		w.Header().Set("Retry-After", fmt.Sprint(int(s.cfg.Limits.AuthWindow.Seconds())))
		http.Error(w, "too many requests", http.StatusTooManyRequests)
		return hash, false
	}
	token, ok := bearer(r.Header.Get("Authorization"))
	if ok {
		hash, ok = s.tokens.match(token)
	}
	if !ok {
		s.auth.fail(ip)
		s.log.Info("auth failed", "ip", ip, "endpoint", endpoint)
		w.Header().Set("WWW-Authenticate", "Bearer")
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return hash, false
	}
	return hash, true
}

// 控制消息（docs/relay-protocol.md 第 4 节）
type message struct {
	Type    string `json:"type"`
	V       int    `json:"v,omitempty"`
	RelayID string `json:"relayId,omitempty"`
	Host    string `json:"host,omitempty"`
	Port    int    `json:"port,omitempty"`
	ConnID  string `json:"connId,omitempty"`
	Code    string `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
}

const protocolVersion = 1

// 关闭码（docs/relay-protocol.md 4.4）
const (
	closeReplaced           websocket.StatusCode = 4000
	closeBadMessage         websocket.StatusCode = 4400
	closeRelayIDTaken       websocket.StatusCode = 4409
	closeVersionUnsupported websocket.StatusCode = 4426
	closeHostLimit          websocket.StatusCode = 4429
)

type protocolError struct {
	code   string
	status websocket.StatusCode
	text   string
}

var (
	errBadMessage         = &protocolError{"BAD_MESSAGE", closeBadMessage, "bad message"}
	errRelayIDInvalid     = &protocolError{"RELAY_ID_INVALID", closeBadMessage, "relayId must be 26 characters of [a-z2-7]"}
	errVersionUnsupported = &protocolError{"VERSION_UNSUPPORTED", closeVersionUnsupported, "unsupported protocol version"}
	errTaken              = &protocolError{"RELAY_ID_TAKEN", closeRelayIDTaken, "relayId is registered with another token"}
	errLimit              = &protocolError{"HOST_LIMIT", closeHostLimit, "too many hosts"}
)

func (s *Server) handleHost(w http.ResponseWriter, r *http.Request) {
	token, ok := s.authenticate(w, r, "host")
	if !ok {
		return
	}
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		return
	}
	c.SetReadLimit(maxControlMessage)
	if !s.track(c) {
		c.CloseNow()
		return
	}
	defer s.untrack(c)
	s.serveControl(c, token, remoteIP(addrOf(r.RemoteAddr)))
}

func (s *Server) serveControl(c *websocket.Conn, token [32]byte, ip string) {
	fail := func(e *protocolError) {
		ctx, cancel := context.WithTimeout(s.ctx, 2*time.Second)
		defer cancel()
		_ = writeJSON(ctx, c, message{Type: "error", Code: e.code, Message: e.text})
		_ = c.Close(e.status, e.code)
	}

	// 只有这一个 goroutine 读控制连接。不能给 Read 设超时：coder/websocket 在 Read 的 ctx 到期时会直接关闭连接，
	// 那样就发不出 error 消息了。登记超时由下面的 timer 负责。
	done := make(chan struct{})
	defer close(done)
	msgs := make(chan message)
	readErr := make(chan error, 1)
	go func() {
		for {
			msg, err := readMessage(s.ctx, c)
			if err != nil {
				readErr <- err
				return
			}
			select {
			case msgs <- msg:
			case <-done:
				return
			}
		}
	}()

	// 4.1 登记
	timer := time.NewTimer(s.cfg.Limits.RegisterTimeout)
	var reg message
	select {
	case reg = <-msgs:
		timer.Stop()
	case <-readErr:
		fail(errBadMessage)
		return
	case <-timer.C:
		fail(errBadMessage)
		return
	case <-s.ctx.Done():
		return
	}
	switch {
	case reg.Type != "register":
		fail(errBadMessage)
		return
	case reg.V < protocolVersion:
		fail(errVersionUnsupported)
		return
	case !validRelayID(reg.RelayID):
		fail(errRelayIDInvalid)
		return
	}
	relayID := reg.RelayID

	// registered 必须先于任何 incoming 发出（被替换时 hub 会立刻转来等待中的连接），
	// 所以 incoming 等 registered 写完再发。hub 的锁里不做网络操作，notify 只启动 goroutine。
	sent := make(chan struct{})
	ctrl := &control{closed: make(chan struct{})}
	ctrl.notify = func(connID string) {
		go func() {
			select {
			case <-sent:
			case <-s.ctx.Done():
				return
			}
			ctx, cancel := context.WithTimeout(s.ctx, 5*time.Second)
			defer cancel()
			_ = writeJSON(ctx, c, message{Type: "incoming", ConnID: connID})
		}()
	}

	replaced, err := s.hub.register(relayID, token, ctrl)
	switch {
	case errors.Is(err, errRelayIDTaken):
		s.log.Info("register rejected: relayId taken", "relay", shortID(relayID), "ip", ip)
		fail(errTaken)
		return
	case errors.Is(err, errHostLimit):
		s.log.Info("register rejected: host limit", "relay", shortID(relayID), "ip", ip)
		fail(errLimit)
		return
	case err != nil:
		fail(errBadMessage)
		return
	}
	defer s.hub.unregister(relayID, ctrl)

	wctx, wcancel := context.WithTimeout(s.ctx, 5*time.Second)
	err = writeJSON(wctx, c, message{Type: "registered", V: protocolVersion, RelayID: relayID,
		Host: relayID + "." + s.cfg.Domain, Port: s.cfg.PublicPort})
	wcancel()
	close(sent)
	if err != nil {
		c.CloseNow()
		return
	}
	if replaced != nil {
		s.log.Warn("host replaced by a new registration", "relay", shortID(relayID), "ip", ip)
	} else {
		s.log.Info("host registered", "relay", shortID(relayID), "ip", ip)
	}

	ticker := time.NewTicker(s.cfg.Limits.PingInterval)
	defer ticker.Stop()
	for {
		select {
		case msg := <-msgs:
			// 不认识的消息忽略；再次登记属于 BAD_MESSAGE（4.1）
			if msg.Type == "register" {
				fail(errBadMessage)
				s.log.Info("host disconnected: duplicate register", "relay", shortID(relayID), "ip", ip)
				return
			}
		case err := <-readErr:
			switch {
			case errors.Is(err, errInvalidJSON):
				fail(errBadMessage)
			case errors.Is(err, errBinaryFrame):
				_ = c.Close(websocket.StatusUnsupportedData, "binary frame")
			default:
				c.CloseNow()
			}
			s.log.Info("host disconnected", "relay", shortID(relayID), "ip", ip)
			return
		case <-ctrl.closed:
			// 被同一个 token 的新登记替换（4.2）
			_ = c.Close(closeReplaced, "replaced")
			return
		case <-ticker.C:
			ctx, cancel := context.WithTimeout(s.ctx, s.cfg.Limits.PingInterval)
			err := c.Ping(ctx)
			cancel()
			if err != nil {
				c.CloseNow()
				s.log.Info("host timed out", "relay", shortID(relayID), "ip", ip)
				return
			}
		case <-s.ctx.Done():
			return
		}
	}
}

var (
	errInvalidJSON = errors.New("invalid json")
	errBinaryFrame = errors.New("binary frame")
)

func readMessage(ctx context.Context, c *websocket.Conn) (message, error) {
	typ, data, err := c.Read(ctx)
	if err != nil {
		return message{}, err
	}
	if typ != websocket.MessageText {
		return message{}, errBinaryFrame
	}
	var m message
	if err := json.Unmarshal(data, &m); err != nil || m.Type == "" {
		return message{}, errInvalidJSON
	}
	return m, nil
}

func writeJSON(ctx context.Context, c *websocket.Conn, m message) error {
	data, err := json.Marshal(m)
	if err != nil {
		return err
	}
	return c.Write(ctx, websocket.MessageText, data)
}

func (s *Server) handleConn(w http.ResponseWriter, r *http.Request) {
	token, ok := s.authenticate(w, r, "conn")
	if !ok {
		return
	}
	p := s.hub.claim(r.PathValue("connID"), token)
	if p == nil {
		http.NotFound(w, r)
		return
	}
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		p.ready <- closedConn{}
		return
	}
	c.SetReadLimit(maxDataFrame)
	// 文本帧会让 NetConn 的读取出错，连接随之关闭（第 5 节：只用二进制帧）。
	p.ready <- websocket.NetConn(s.ctx, c, websocket.MessageBinary)
}

func (s *Server) track(c *websocket.Conn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ctx.Err() != nil {
		return false
	}
	s.controls[c] = struct{}{}
	return true
}

func (s *Server) untrack(c *websocket.Conn) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.controls, c)
}

// prefixConn 先读出 prefix（读 SNI 时已经读走的字节），再读底层连接。
type prefixConn struct {
	net.Conn
	prefix []byte
}

func (c *prefixConn) Read(b []byte) (int, error) {
	if len(c.prefix) > 0 {
		n := copy(b, c.prefix)
		c.prefix = c.prefix[n:]
		return n, nil
	}
	return c.Conn.Read(b)
}

// chanListener 把 route 分出来的连接交给 http.Server。
type chanListener struct {
	ch   chan net.Conn
	done chan struct{}
	once sync.Once
}

func newChanListener() *chanListener {
	return &chanListener{ch: make(chan net.Conn), done: make(chan struct{})}
}

func (l *chanListener) push(c net.Conn) bool {
	select {
	case l.ch <- c:
		return true
	case <-l.done:
		return false
	}
}

func (l *chanListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.ch:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l *chanListener) Close() error {
	l.once.Do(func() { close(l.done) })
	return nil
}

func (l *chanListener) Addr() net.Addr { return &net.TCPAddr{} }

// closedConn 用来在升级 WebSocket 失败时唤醒等待中的手机连接。
type closedConn struct{ net.Conn }

func (closedConn) Write([]byte) (int, error) { return 0, net.ErrClosed }
func (closedConn) Read([]byte) (int, error)  { return 0, io.EOF }
func (closedConn) Close() error              { return nil }

func remoteIP(addr net.Addr) string {
	if addr == nil {
		return ""
	}
	host, _, err := net.SplitHostPort(addr.String())
	if err != nil {
		return addr.String()
	}
	return host
}

type stringAddr string

func (a stringAddr) Network() string { return "tcp" }
func (a stringAddr) String() string  { return string(a) }

func addrOf(s string) net.Addr { return stringAddr(s) }
