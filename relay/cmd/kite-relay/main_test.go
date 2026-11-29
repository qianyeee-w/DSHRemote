package main

import (
	"strings"
	"testing"
)

func TestNormalizeDomain(t *testing.T) {
	for in, want := range map[string]string{
		"relay.example.com":              "relay.example.com",
		"Relay.Example.COM.":             "relay.example.com",
		" relay.example.com":             "relay.example.com",
		"localhost":                      "",
		"":                               "",
		"-a.example.com":                 "",
		"a_b.example.com":                "",
		"a..example.com":                 "",
		"*.example.com":                  "",
		"中继.example.com":                 "",
		strings.Repeat("a", 64) + ".com": "",
	} {
		got, err := normalizeDomain(in)
		if want == "" && err == nil {
			t.Errorf("%q 应该被拒绝", in)
		}
		if want != "" && got != want {
			t.Errorf("%q: got %q, %v", in, got, err)
		}
	}
}

func TestParseOptions(t *testing.T) {
	hash := strings.Repeat("ab", 32)
	o, err := parseOptions([]string{"-domain", "relay.example.com", "-listen", ":8443", "-token-hashes", hash + ", " + strings.ToUpper(hash)}, true)
	if err != nil {
		t.Fatal(err)
	}
	if o.publicPort != 8443 || len(o.tokenHashes) != 2 {
		t.Fatalf("%+v", o)
	}
	o, err = parseOptions([]string{"-domain", "relay.example.com", "-listen", ":8443", "-public-port", "443", "-token-hashes", hash}, true)
	if err != nil || o.publicPort != 443 {
		t.Fatalf("%+v %v", o, err)
	}
	for name, args := range map[string][]string{
		"没有 token":   {"-domain", "relay.example.com"},
		"token 格式不对": {"-domain", "relay.example.com", "-token-hashes", "abc"},
		"没有域名":       {"-token-hashes", hash},
		"端口不对":       {"-domain", "relay.example.com", "-token-hashes", hash, "-public-port", "70000"},
		"监听地址不对":     {"-domain", "relay.example.com", "-token-hashes", hash, "-listen", "8443"},
		"多余参数":       {"-domain", "relay.example.com", "-token-hashes", hash, "extra"},
	} {
		t.Setenv("KITE_RELAY_DOMAIN", "")
		if _, err := parseOptions(args, true); err == nil {
			t.Errorf("%s: 应该报错", name)
		}
	}
	// fingerprint 命令不需要 token
	if _, err := parseOptions([]string{"-domain", "relay.example.com"}, false); err != nil {
		t.Fatal(err)
	}
}
