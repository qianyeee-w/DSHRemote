package relay

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net"
	"regexp"
	"sync"
)

// relayIDPattern：26 个字符的小写 base32（docs/protocol.md 1.1）
var relayIDPattern = regexp.MustCompile(`^[a-z2-7]{26}$`)

func validRelayID(id string) bool { return relayIDPattern.MatchString(id) }

// shortID 是日志里用的 relayId 前 6 个字符（docs/relay-protocol.md 第 7 节）。
func shortID(id string) string {
	if len(id) > 6 {
		return id[:6]
	}
	return id
}

var (
	errRelayIDTaken = errors.New("relay id taken")
	errHostLimit    = errors.New("host limit")
	errConnLimit    = errors.New("conn limit")
	errNoHost       = errors.New("no host")
)

// hub 记录在线的电脑和等待数据连接的手机连接。所有状态只在内存中。
type hub struct {
	mu       sync.Mutex
	limits   Limits
	hosts    map[string]*host    // relayId → 在线的电脑
	pendings map[string]*pending // connId → 等待电脑打开数据连接的手机连接
}

// host 是一台在线的电脑。被同一个 token 的新登记替换时，ctrl 换成新的控制连接，host 本身不变。
type host struct {
	relayID string
	token   [32]byte
	ctrl    *control
	conns   int // 手机连接数（等待中的 + 正在转发的）
}

// control 是一条已登记的控制连接，notify 用来把 incoming 发给电脑。
type control struct {
	notify func(connID string)
	closed chan struct{} // hub 不再使用这条控制连接时关闭（被替换或注销）
}

// pending 是一条等待数据连接的手机连接。
type pending struct {
	id      string
	host    *host
	ready   chan net.Conn // 数据连接建立后放进来，容量 1
	dropped chan struct{} // 电脑下线时关闭
}

func newHub(limits Limits) *hub {
	return &hub{limits: limits, hosts: map[string]*host{}, pendings: map[string]*pending{}}
}

// register 登记 relayId。被同一个 token 在线登记过时替换旧的控制连接，返回旧的（调用方以 4000 关闭它），
// 并把还在等待的手机连接重新通知给新的控制连接。
func (h *hub) register(relayID string, token [32]byte, ctrl *control) (replaced *control, err error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	existing, ok := h.hosts[relayID]
	if ok {
		if subtle.ConstantTimeCompare(existing.token[:], token[:]) != 1 {
			return nil, errRelayIDTaken
		}
		replaced = existing.ctrl
		close(replaced.closed)
		existing.ctrl = ctrl
		for _, p := range h.pendings {
			if p.host == existing {
				ctrl.notify(p.id)
			}
		}
		return replaced, nil
	}
	if len(h.hosts) >= h.limits.MaxHosts {
		return nil, errHostLimit
	}
	h.hosts[relayID] = &host{relayID: relayID, token: token, ctrl: ctrl}
	return nil, nil
}

// unregister 在控制连接断开时调用。只有 ctrl 仍是当前的控制连接时才注销（被替换的旧连接断开时什么也不做），
// 并且放弃所有还在等待的手机连接。正在转发的连接不受影响。
func (h *hub) unregister(relayID string, ctrl *control) {
	h.mu.Lock()
	defer h.mu.Unlock()
	existing, ok := h.hosts[relayID]
	if !ok || existing.ctrl != ctrl {
		return
	}
	delete(h.hosts, relayID)
	close(ctrl.closed)
	for id, p := range h.pendings {
		if p.host == existing {
			delete(h.pendings, id)
			close(p.dropped)
		}
	}
}

// open 为一条手机连接分配 connId，并通知电脑。
func (h *hub) open(relayID string) (*pending, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	existing, ok := h.hosts[relayID]
	if !ok {
		return nil, errNoHost
	}
	if existing.conns >= h.limits.MaxConnsPerHost {
		return nil, errConnLimit
	}
	id, err := randomID(16)
	if err != nil {
		return nil, err
	}
	p := &pending{id: id, host: existing, ready: make(chan net.Conn, 1), dropped: make(chan struct{})}
	h.pendings[id] = p
	existing.conns++
	existing.ctrl.notify(id)
	return p, nil
}

// claim 由数据连接调用：connId 存在、而且 token 和登记这台电脑的 token 相同时取走它。
// 其他情况（不存在、用过、过期、token 不同）都返回 nil，调用方一律回 404。
func (h *hub) claim(connID string, token [32]byte) *pending {
	h.mu.Lock()
	defer h.mu.Unlock()
	p, ok := h.pendings[connID]
	if !ok || subtle.ConstantTimeCompare(p.host.token[:], token[:]) != 1 {
		return nil
	}
	delete(h.pendings, connID)
	return p
}

// expire 在等待超时时调用。返回 false 表示数据连接已经抢先取走了它，调用方应该等 ready。
func (h *hub) expire(p *pending) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.pendings[p.id] != p {
		return false
	}
	delete(h.pendings, p.id)
	return true
}

// release 在手机连接结束时调用（无论有没有转发成功）。
func (h *hub) release(p *pending) {
	h.mu.Lock()
	defer h.mu.Unlock()
	p.host.conns--
}

func randomID(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}
