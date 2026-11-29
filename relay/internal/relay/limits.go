package relay

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"strings"
	"sync"
	"time"
)

// Limits 是中继的限制和超时（docs/relay-protocol.md 第 6 节）。测试里会调小。
type Limits struct {
	MaxHosts        int           // 在线电脑数
	MaxConnsPerHost int           // 每个 relayId 同时的手机连接（含等待数据连接的）
	RatePerSecond   float64       // 每个 IP 的新连接速率
	RateBurst       int           // 每个 IP 的突发连接数
	HelloTimeout    time.Duration // 读 TLS 握手开头
	RegisterTimeout time.Duration // 控制连接建立后到登记
	DialBackTimeout time.Duration // 电脑端打开数据连接
	PingInterval    time.Duration // 控制连接的心跳间隔；等 pong 也最多等这么久
	AuthFailures    int           // 一个 IP 在 AuthWindow 内认证失败多少次后被暂时拒绝
	AuthWindow      time.Duration
}

// DefaultLimits 返回协议规定的值。
func DefaultLimits() Limits {
	return Limits{
		MaxHosts:        32,
		MaxConnsPerHost: 16,
		RatePerSecond:   5,
		RateBurst:       20,
		HelloTimeout:    5 * time.Second,
		RegisterTimeout: 10 * time.Second,
		DialBackTimeout: 10 * time.Second,
		PingInterval:    20 * time.Second,
		AuthFailures:    10,
		AuthWindow:      time.Minute,
	}
}

// 控制消息和数据帧的大小上限（docs/relay-protocol.md 第 4、5 节）
const (
	maxControlMessage = 4 * 1024
	maxDataFrame      = 64 * 1024
)

// tokens 保存登记 token 的 SHA-256，用恒定时间比较。
type tokens struct{ hashes [][32]byte }

const tokenLen = 43 // 32 字节的 base64url，不加填充

// HashToken 返回 token 的 SHA-256。
func HashToken(token string) [32]byte { return sha256.Sum256([]byte(token)) }

// bearer 从 Authorization 头取出格式正确的 token。
func bearer(header string) (string, bool) {
	token, ok := strings.CutPrefix(header, "Bearer ")
	if !ok || len(token) != tokenLen {
		return "", false
	}
	if _, err := base64.RawURLEncoding.DecodeString(token); err != nil {
		return "", false
	}
	return token, true
}

// match 返回 token 对应的哈希；不在配置中时 ok 为 false。所有配置项都比较一遍，不提前返回。
func (t tokens) match(token string) (hash [32]byte, ok bool) {
	h := HashToken(token)
	found := 0
	for _, want := range t.hashes {
		found |= subtle.ConstantTimeCompare(h[:], want[:])
	}
	return h, found == 1
}

// rateLimiter 是按 IP 的令牌桶。
type rateLimiter struct {
	mu      sync.Mutex
	rate    float64
	burst   float64
	buckets map[string]*bucket
	now     func() time.Time
}

type bucket struct {
	tokens float64
	last   time.Time
}

func newRateLimiter(rate float64, burst int, now func() time.Time) *rateLimiter {
	return &rateLimiter{rate: rate, burst: float64(burst), buckets: map[string]*bucket{}, now: now}
}

func (r *rateLimiter) allow(ip string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	b, ok := r.buckets[ip]
	if !ok {
		b = &bucket{tokens: r.burst, last: now}
		r.buckets[ip] = b
	}
	b.tokens = min(r.burst, b.tokens+now.Sub(b.last).Seconds()*r.rate)
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

// sweep 删除已经回满的桶，避免表无限增长。
func (r *rateLimiter) sweep() {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	for ip, b := range r.buckets {
		if b.tokens+now.Sub(b.last).Seconds()*r.rate >= r.burst {
			delete(r.buckets, ip)
		}
	}
}

// authLimiter 记录每个 IP 的认证失败次数：一个窗口内失败达到上限后，在下一个窗口结束前拒绝这个 IP。
type authLimiter struct {
	mu     sync.Mutex
	max    int
	window time.Duration
	byIP   map[string]*failures
	now    func() time.Time
}

type failures struct {
	count        int
	windowStart  time.Time
	blockedUntil time.Time
}

func newAuthLimiter(max int, window time.Duration, now func() time.Time) *authLimiter {
	return &authLimiter{max: max, window: window, byIP: map[string]*failures{}, now: now}
}

func (a *authLimiter) blocked(ip string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	f, ok := a.byIP[ip]
	return ok && a.now().Before(f.blockedUntil)
}

func (a *authLimiter) fail(ip string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.now()
	f, ok := a.byIP[ip]
	if !ok || now.Sub(f.windowStart) >= a.window {
		f = &failures{windowStart: now}
		a.byIP[ip] = f
	}
	f.count++
	if f.count >= a.max {
		f.blockedUntil = now.Add(a.window)
	}
}

func (a *authLimiter) sweep() {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.now()
	for ip, f := range a.byIP {
		if now.Sub(f.windowStart) >= a.window && !now.Before(f.blockedUntil) {
			delete(a.byIP, ip)
		}
	}
}
