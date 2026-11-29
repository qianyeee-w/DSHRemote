package relay

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

// 中继自己的证书（docs/relay-protocol.md 第 2 节）：自签名，电脑端按公钥指纹固定。
const (
	keyFile      = "relay-key.pem"
	certFile     = "relay-cert.pem"
	certValidity = 10 * 365 * 24 * time.Hour
	renewBefore  = 30 * 24 * time.Hour
	dataDirPerm  = 0o700
	secretPerm   = 0o600
	publicPerm   = 0o644
)

// Identity 是中继的 TLS 身份。
type Identity struct {
	Cert        tls.Certificate
	Fingerprint string
}

// Fingerprint 计算公钥指纹：SubjectPublicKeyInfo（DER）的 SHA-256，base64url，不加填充。
// 和 docs/protocol.md 第 1 节、packages/core/src/tls/certificate.js 的算法相同。
func Fingerprint(cert *x509.Certificate) string {
	sum := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// LoadOrCreateIdentity 读取 dir 下的密钥和证书；没有密钥时生成新的。
// 证书缺失、损坏、和私钥不匹配、域名不对或 30 天内到期时，用同一把私钥重新签发，指纹不变。
func LoadOrCreateIdentity(dir, domain string, now time.Time) (*Identity, error) {
	if err := os.MkdirAll(dir, dataDirPerm); err != nil {
		return nil, fmt.Errorf("创建数据目录失败: %w", err)
	}
	// 目录已经存在时 MkdirAll 不改权限；私钥在里面，收紧到只有自己能读
	if runtime.GOOS != "windows" {
		if err := os.Chmod(dir, dataDirPerm); err != nil {
			return nil, fmt.Errorf("设置数据目录权限失败: %w", err)
		}
	}
	key, err := loadOrCreateKey(filepath.Join(dir, keyFile))
	if err != nil {
		return nil, err
	}
	certPath := filepath.Join(dir, certFile)
	cert, ok := loadCert(certPath, key, domain, now)
	if !ok {
		der, err := issue(key, domain, now)
		if err != nil {
			return nil, err
		}
		if err := writeFileAtomic(certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), publicPerm); err != nil {
			return nil, err
		}
		if cert, err = x509.ParseCertificate(der); err != nil {
			return nil, err
		}
	}
	return &Identity{
		Cert:        tls.Certificate{Certificate: [][]byte{cert.Raw}, PrivateKey: key, Leaf: cert},
		Fingerprint: Fingerprint(cert),
	}, nil
}

func loadOrCreateKey(path string) (*ecdsa.PrivateKey, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			return nil, err
		}
		der, err := x509.MarshalPKCS8PrivateKey(key)
		if err != nil {
			return nil, err
		}
		if err := writeFileAtomic(path, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), secretPerm); err != nil {
			return nil, err
		}
		return key, nil
	}
	if err != nil {
		return nil, fmt.Errorf("读取私钥失败: %w", err)
	}
	// 私钥损坏时不自动重新生成：那样指纹会变，所有电脑都要改配置。报错让用户决定。
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "PRIVATE KEY" {
		return nil, errors.New("私钥文件 " + keyFile + " 已损坏；删除它会生成新的密钥，所有电脑端都要更新中继指纹")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	key, ok := parsed.(*ecdsa.PrivateKey)
	if err != nil || !ok || key.Curve != elliptic.P256() {
		return nil, errors.New("私钥文件 " + keyFile + " 已损坏；删除它会生成新的密钥，所有电脑端都要更新中继指纹")
	}
	return key, nil
}

func loadCert(path string, key *ecdsa.PrivateKey, domain string, now time.Time) (*x509.Certificate, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, false
	}
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "CERTIFICATE" {
		return nil, false
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return nil, false
	}
	pub, ok := cert.PublicKey.(*ecdsa.PublicKey)
	if !ok || !pub.Equal(&key.PublicKey) {
		return nil, false
	}
	if len(cert.DNSNames) != 1 || cert.DNSNames[0] != domain {
		return nil, false
	}
	if now.Before(cert.NotBefore) || now.Add(renewBefore).After(cert.NotAfter) {
		return nil, false
	}
	return cert, true
}

func issue(key *ecdsa.PrivateKey, domain string, now time.Time) ([]byte, error) {
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		return nil, err
	}
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: domain},
		DNSNames:              []string{domain},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(certValidity),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}
	return x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
}

// writeFileAtomic 先写临时文件再改名，避免写到一半时断电留下损坏的文件。
func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name) // 改名成功后这里什么也不做
	if err := tmp.Chmod(perm); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(name, path)
}
