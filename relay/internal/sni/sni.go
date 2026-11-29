// Package sni 从 TLS 连接的开头读出 ClientHello 里的 SNI，不解密、不终结 TLS。
//
// 中继按 SNI 决定把手机的连接转给哪台电脑（docs/relay-protocol.md 第 1 节）。
// 这里只解析到 server_name 扩展为止，读到的原始字节原样返回，由调用方补发给真正的 TLS 终点。
package sni

import (
	"encoding/binary"
	"errors"
	"io"
	"strings"
)

// MaxBytes 是为了取出 SNI 最多读取的字节数（docs/relay-protocol.md 第 6 节）。
const MaxBytes = 16 * 1024

const (
	recordHeaderLen      = 5
	recordTypeHandshake  = 22
	handshakeClientHello = 1
	extServerName        = 0
	nameTypeHostName     = 0
	maxRecordLen         = 16384 + 2048 // TLS 1.2 允许的密文记录长度上限，明文记录更短
)

var (
	// ErrNotTLS 表示连接开头不是 TLS 握手。
	ErrNotTLS = errors.New("sni: not a TLS handshake")
	// ErrMalformed 表示 ClientHello 格式不对。
	ErrMalformed = errors.New("sni: malformed ClientHello")
	// ErrTooLarge 表示读了 MaxBytes 还没拿到完整的 ClientHello。
	ErrTooLarge = errors.New("sni: ClientHello too large")
)

// Read 读取 ClientHello，返回其中的主机名（小写、去掉末尾的点；没有 SNI 时为空）和已经读到的全部字节。
// 出错时 raw 仍然是已经读到的字节，调用方一般直接关闭连接。
// ClientHello 可以被拆在多个握手记录里，这里会拼起来。
func Read(r io.Reader) (serverName string, raw []byte, err error) {
	var hello []byte // 拼起来的握手消息
	header := make([]byte, recordHeaderLen)
	for {
		if _, err = io.ReadFull(r, header); err != nil {
			return "", raw, readErr(err, len(raw) == 0)
		}
		raw = append(raw, header...)
		if header[0] != recordTypeHandshake || header[1] != 3 {
			return "", raw, ErrNotTLS
		}
		n := int(binary.BigEndian.Uint16(header[3:5]))
		if n == 0 || n > maxRecordLen {
			return "", raw, ErrMalformed
		}
		if len(raw)+n > MaxBytes {
			return "", raw, ErrTooLarge
		}
		body := make([]byte, n)
		if _, err = io.ReadFull(r, body); err != nil {
			return "", raw, readErr(err, false)
		}
		raw = append(raw, body...)
		hello = append(hello, body...)

		if len(hello) < 4 {
			continue
		}
		if hello[0] != handshakeClientHello {
			return "", raw, ErrNotTLS
		}
		msgLen := int(hello[1])<<16 | int(hello[2])<<8 | int(hello[3])
		if 4+msgLen > MaxBytes {
			return "", raw, ErrTooLarge
		}
		if len(hello) < 4+msgLen {
			continue
		}
		name, perr := parseClientHello(hello[4 : 4+msgLen])
		if perr != nil {
			return "", raw, perr
		}
		return name, raw, nil
	}
}

func readErr(err error, atStart bool) error {
	if errors.Is(err, io.EOF) && atStart {
		return io.EOF
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return ErrMalformed
	}
	return err
}

// parseClientHello 解析 ClientHello 消息体（不含 4 字节的握手头）。
func parseClientHello(b []byte) (string, error) {
	p := parser{b: b}
	p.skip(2 + 32)       // legacy_version、random
	p.skip(int(p.u8()))  // legacy_session_id
	p.skip(int(p.u16())) // cipher_suites
	p.skip(int(p.u8()))  // legacy_compression_methods
	if p.bad {
		return "", ErrMalformed
	}
	if p.rest() == 0 {
		return "", nil // 没有扩展（很老的客户端）
	}
	ext := parser{b: p.bytes(int(p.u16()))}
	if p.bad || p.rest() != 0 {
		return "", ErrMalformed
	}
	name := ""
	seen := false
	for ext.rest() > 0 {
		typ := ext.u16()
		data := ext.bytes(int(ext.u16()))
		if ext.bad {
			return "", ErrMalformed
		}
		if typ != extServerName {
			continue
		}
		if seen {
			return "", ErrMalformed // 同一扩展出现两次
		}
		seen = true
		n, err := parseServerName(data)
		if err != nil {
			return "", err
		}
		name = n
	}
	return name, nil
}

func parseServerName(b []byte) (string, error) {
	p := parser{b: b}
	list := parser{b: p.bytes(int(p.u16()))}
	if p.bad || p.rest() != 0 {
		return "", ErrMalformed
	}
	name := ""
	for list.rest() > 0 {
		typ := list.u8()
		host := list.bytes(int(list.u16()))
		if list.bad {
			return "", ErrMalformed
		}
		if typ != nameTypeHostName {
			continue
		}
		if name != "" {
			return "", ErrMalformed // RFC 6066：同一类型只能有一个名字
		}
		h, ok := normalizeHost(host)
		if !ok {
			return "", ErrMalformed
		}
		name = h
	}
	return name, nil
}

// normalizeHost 只接受 ASCII 字母、数字、连字符和点组成的主机名，转成小写并去掉末尾的点。
func normalizeHost(b []byte) (string, bool) {
	if len(b) == 0 || len(b) > 255 {
		return "", false
	}
	for _, c := range b {
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', c == '-', c == '.':
		default:
			return "", false
		}
	}
	h := strings.TrimSuffix(strings.ToLower(string(b)), ".")
	if h == "" {
		return "", false
	}
	return h, true
}

// parser 是一个出错后不再前进的字节读取器：任何越界都把 bad 置为 true，之后的读取返回零值。
type parser struct {
	b   []byte
	bad bool
}

func (p *parser) rest() int { return len(p.b) }

func (p *parser) bytes(n int) []byte {
	if p.bad || n < 0 || n > len(p.b) {
		p.bad = true
		return nil
	}
	v := p.b[:n]
	p.b = p.b[n:]
	return v
}

func (p *parser) skip(n int) { p.bytes(n) }

func (p *parser) u8() uint8 {
	v := p.bytes(1)
	if v == nil {
		return 0
	}
	return v[0]
}

func (p *parser) u16() uint16 {
	v := p.bytes(2)
	if v == nil {
		return 0
	}
	return binary.BigEndian.Uint16(v)
}
