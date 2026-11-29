package relay

import (
	"strings"
	"testing"
	"time"
)

type fakeClock struct{ t time.Time }

func (c *fakeClock) now() time.Time { return c.t }

func TestRateLimiter(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1000, 0)}
	r := newRateLimiter(2, 3, clock.now)
	for i := 0; i < 3; i++ {
		if !r.allow("a") {
			t.Fatalf("突发内的第 %d 条应该允许", i+1)
		}
	}
	if r.allow("a") {
		t.Fatal("超过突发应该拒绝")
	}
	if !r.allow("b") {
		t.Fatal("不同 IP 互不影响")
	}
	clock.t = clock.t.Add(500 * time.Millisecond) // 每秒 2 个，半秒补 1 个
	if !r.allow("a") || r.allow("a") {
		t.Fatal("应该正好补回 1 个")
	}
	clock.t = clock.t.Add(time.Hour)
	r.sweep()
	if len(r.buckets) != 0 {
		t.Fatal("回满的桶应该被清理")
	}
}

func TestAuthLimiter(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1000, 0)}
	a := newAuthLimiter(3, time.Minute, clock.now)
	a.fail("a")
	a.fail("a")
	if a.blocked("a") {
		t.Fatal("还没到上限")
	}
	a.fail("a")
	if !a.blocked("a") || a.blocked("b") {
		t.Fatal("到上限后只锁这个 IP")
	}
	clock.t = clock.t.Add(time.Minute)
	if a.blocked("a") {
		t.Fatal("一个窗口后解除")
	}
	// 窗口过去后重新计数
	a.fail("a")
	if a.blocked("a") {
		t.Fatal("新窗口重新计数")
	}
	clock.t = clock.t.Add(2 * time.Minute)
	a.sweep()
	if len(a.byIP) != 0 {
		t.Fatal("过期的记录应该被清理")
	}
}

func TestBearer(t *testing.T) {
	good := strings.Repeat("A", 43)
	for header, want := range map[string]bool{
		"Bearer " + good:            true,
		"bearer " + good:            false,
		"Bearer " + good + "A":      false,
		"Bearer " + good[:42]:       false,
		"Bearer " + good[:42] + "+": false,
		"Bearer  " + good:           false,
		good:                        false,
		"":                          false,
	} {
		if _, ok := bearer(header); ok != want {
			t.Errorf("%q: got %v", header, ok)
		}
	}
	tk := tokens{hashes: [][32]byte{HashToken(good)}}
	if _, ok := tk.match(good); !ok {
		t.Fatal("配置中的 token 应该匹配")
	}
	if _, ok := tk.match(strings.Repeat("B", 43)); ok {
		t.Fatal("别的 token 不应该匹配")
	}
}

func TestValidRelayID(t *testing.T) {
	for id, want := range map[string]bool{
		"k7m2q3xpa3b4c5d6e7f2g3h4i5":  true,
		"k7m2q3xpa3b4c5d6e7f2g3h4i":   false, // 25
		"k7m2q3xpa3b4c5d6e7f2g3h4i55": false, // 27
		"k7m2q3xpa3b4c5d6e7f2g3h4i8":  false, // 8 不在 base32 里
		"K7m2q3xpa3b4c5d6e7f2g3h4i5":  false,
		"k7m2q3xpa3b4c5d6e7f2g3h4i-":  false,
	} {
		if validRelayID(id) != want {
			t.Errorf("%q: want %v", id, want)
		}
	}
}
