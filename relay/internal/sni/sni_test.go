package sni

import (
	"bytes"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"testing"
	"time"
)

// clientHello 用真实的 crypto/tls 客户端生成一条 ClientHello，返回它发出的第一批字节。
func clientHello(t testing.TB, serverName string) []byte {
	t.Helper()
	c, s := net.Pipe()
	defer c.Close()
	defer s.Close()
	go func() {
		conf := &tls.Config{ServerName: serverName, InsecureSkipVerify: true} //nolint:gosec // 只用来产生握手字节，不建立连接
		_ = tls.Client(c, conf).Handshake()
	}()
	_ = s.SetReadDeadline(time.Now().Add(5 * time.Second))
	header := make([]byte, 5)
	if _, err := io.ReadFull(s, header); err != nil {
		t.Fatal(err)
	}
	body := make([]byte, binary.BigEndian.Uint16(header[3:5]))
	if _, err := io.ReadFull(s, body); err != nil {
		t.Fatal(err)
	}
	return append(header, body...)
}

// split 把一条握手记录拆成两条，测试拼接。
func split(rec []byte, at int) []byte {
	body := rec[5:]
	mk := func(b []byte) []byte {
		h := []byte{rec[0], rec[1], rec[2], 0, 0}
		binary.BigEndian.PutUint16(h[3:], uint16(len(b)))
		return append(h, b...)
	}
	return append(mk(body[:at]), mk(body[at:])...)
}

func TestReadServerName(t *testing.T) {
	for _, name := range []string{"abc.relay.example.com", "Relay.Example.COM"} {
		hello := clientHello(t, name)
		got, raw, err := Read(bytes.NewReader(append(hello, "tail"...)))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if want := bytes.ToLower([]byte(name)); got != string(want) {
			t.Errorf("got %q, want %q", got, want)
		}
		if !bytes.Equal(raw, hello) {
			t.Errorf("%s: raw 应该正好是 ClientHello 的字节，不多读", name)
		}
	}
}

func TestReadNoServerName(t *testing.T) {
	// Go 的客户端在 ServerName 为 IP 时不发送 SNI
	got, _, err := Read(bytes.NewReader(clientHello(t, "127.0.0.1")))
	if err != nil || got != "" {
		t.Fatalf("got %q, %v", got, err)
	}
}

func TestReadFragmented(t *testing.T) {
	hello := clientHello(t, "x.relay.example.com")
	for _, at := range []int{1, 3, 4, 40, len(hello) - 6} {
		rec := split(hello, at)
		got, raw, err := Read(bytes.NewReader(rec))
		if err != nil || got != "x.relay.example.com" {
			t.Fatalf("at %d: got %q, %v", at, got, err)
		}
		if !bytes.Equal(raw, rec) {
			t.Fatalf("at %d: raw 不完整", at)
		}
	}
}

func TestReadRejects(t *testing.T) {
	hello := clientHello(t, "x.relay.example.com")
	big := make([]byte, 5)
	big[0], big[1] = recordTypeHandshake, 3
	binary.BigEndian.PutUint16(big[3:], 16000)
	big = append(big, make([]byte, 16000)...)
	big[5] = handshakeClientHello
	big[6], big[7], big[8] = 0x00, 0xFF, 0xFF // 声称 65535 字节，超过 MaxBytes

	cases := map[string]struct {
		in   []byte
		want error
	}{
		"empty":       {nil, io.EOF},
		"http":        {[]byte("GET / HTTP/1.1\r\nHost: x\r\n\r\n"), ErrNotTLS},
		"truncated":   {hello[:len(hello)-10], ErrMalformed},
		"header only": {hello[:5], ErrMalformed},
		"zero length": {[]byte{22, 3, 1, 0, 0}, ErrMalformed},
		"not hello":   {[]byte{22, 3, 1, 0, 4, 2, 0, 0, 0}, ErrNotTLS},
		"too large":   {big, ErrTooLarge},
	}
	for name, c := range cases {
		_, _, err := Read(bytes.NewReader(c.in))
		if !errors.Is(err, c.want) {
			t.Errorf("%s: got %v, want %v", name, err, c.want)
		}
	}
}

func TestReadRejectsBadHostName(t *testing.T) {
	hello := clientHello(t, "abc.relay.example.com")
	i := bytes.Index(hello, []byte("abc.relay"))
	for _, bad := range []byte{'_', ' ', 0, 0xC3, '/'} {
		mod := bytes.Clone(hello)
		mod[i+1] = bad
		if _, _, err := Read(bytes.NewReader(mod)); !errors.Is(err, ErrMalformed) {
			t.Errorf("%q: got %v", bad, err)
		}
	}
}

func TestReadStopsAtMaxBytes(t *testing.T) {
	// 一连串空的握手记录不能让 Read 无限读下去
	rec := []byte{22, 3, 1, 0, 1, handshakeClientHello}
	var in []byte
	for len(in) < 2*MaxBytes {
		in = append(in, rec...)
	}
	_, raw, err := Read(bytes.NewReader(in))
	if err == nil {
		t.Fatal("应该出错")
	}
	if len(raw) > MaxBytes {
		t.Fatalf("读了 %d 字节，超过 MaxBytes", len(raw))
	}
}

func FuzzRead(f *testing.F) {
	f.Add(clientHello(f, "a.relay.example.com"))
	f.Add(split(clientHello(f, "b.relay.example.com"), 10))
	f.Add([]byte{22, 3, 1, 0, 4, 1, 0, 0, 0})
	f.Fuzz(func(t *testing.T, in []byte) {
		name, raw, _ := Read(bytes.NewReader(in))
		if len(raw) > len(in) || !bytes.Equal(raw, in[:len(raw)]) {
			t.Fatal("raw 必须是输入的前缀")
		}
		if len(raw) > MaxBytes {
			t.Fatal("超过 MaxBytes")
		}
		if _, ok := normalizeHost([]byte(name)); name != "" && !ok {
			t.Fatalf("返回了不合法的主机名 %q", name)
		}
	})
}
