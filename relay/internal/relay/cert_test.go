package relay

import (
	"crypto/x509"
	"encoding/pem"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestIdentityStable(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	a, err := LoadOrCreateIdentity(dir, "relay.test", now)
	if err != nil {
		t.Fatal(err)
	}
	b, err := LoadOrCreateIdentity(dir, "relay.test", now)
	if err != nil {
		t.Fatal(err)
	}
	if a.Fingerprint != b.Fingerprint || string(a.Cert.Certificate[0]) != string(b.Cert.Certificate[0]) {
		t.Fatal("第二次启动应该原样读出同一张证书")
	}
	if err := a.Cert.Leaf.VerifyHostname("relay.test"); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		for name, want := range map[string]os.FileMode{keyFile: 0o600, certFile: 0o644, ".": 0o700} {
			fi, err := os.Stat(filepath.Join(dir, name))
			if err != nil {
				t.Fatal(err)
			}
			if got := fi.Mode().Perm(); got != want {
				t.Errorf("%s 的权限是 %o，应为 %o", name, got, want)
			}
		}
	}
}

// 证书快到期、损坏、域名改了：用同一把私钥重新签发，指纹不变。
func TestIdentityReissueKeepsFingerprint(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	orig, err := LoadOrCreateIdentity(dir, "relay.test", now)
	if err != nil {
		t.Fatal(err)
	}
	certPath := filepath.Join(dir, certFile)

	cases := map[string]func() (time.Time, string){
		"快到期": func() (time.Time, string) { return now.Add(certValidity - 10*24*time.Hour), "relay.test" },
		"损坏": func() (time.Time, string) {
			if err := os.WriteFile(certPath, []byte("garbage"), 0o644); err != nil {
				t.Fatal(err)
			}
			return now, "relay.test"
		},
		"换了域名": func() (time.Time, string) { return now, "other.test" },
	}
	for name, setup := range cases {
		at, domain := setup()
		before, _ := os.ReadFile(certPath)
		got, err := LoadOrCreateIdentity(dir, domain, at)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got.Fingerprint != orig.Fingerprint {
			t.Fatalf("%s: 指纹变了", name)
		}
		after, _ := os.ReadFile(certPath)
		if string(before) == string(after) {
			t.Fatalf("%s: 应该重新签发", name)
		}
		if err := got.Cert.Leaf.VerifyHostname(domain); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
}

// 私钥损坏时报错，不悄悄换一把新的（那样所有电脑端都要更新指纹）。
func TestIdentityCorruptKey(t *testing.T) {
	for name, content := range map[string][]byte{
		"不是 PEM": []byte("garbage"),
		"类型不对":   pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte{1}}),
		"内容损坏":   pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: []byte{1, 2, 3}}),
	} {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, keyFile), content, 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := LoadOrCreateIdentity(dir, "relay.test", time.Now())
		if err == nil || !strings.Contains(err.Error(), "已损坏") {
			t.Fatalf("%s: %v", name, err)
		}
		if got, _ := os.ReadFile(filepath.Join(dir, keyFile)); string(got) != string(content) {
			t.Fatalf("%s: 不应该覆盖私钥", name)
		}
	}
}

func TestFingerprintMatchesSPKI(t *testing.T) {
	id, err := LoadOrCreateIdentity(t.TempDir(), "relay.test", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	spki, err := x509.MarshalPKIXPublicKey(id.Cert.Leaf.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	if string(spki) != string(id.Cert.Leaf.RawSubjectPublicKeyInfo) {
		t.Fatal("指纹必须按 SubjectPublicKeyInfo 的 DER 计算")
	}
	if len(id.Fingerprint) != 43 || strings.ContainsAny(id.Fingerprint, "+/=") {
		t.Fatalf("指纹应为 43 个 base64url 字符: %q", id.Fingerprint)
	}
}
