package relay

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

const (
	RelayProtocolVersion = 2
	RelayWSSubprotocol   = "kiki-relay-v1"
)

var (
	hex64Re   = regexp.MustCompile(`^[a-f0-9]{64}$`)
	nonceRe   = regexp.MustCompile(`^[a-f0-9]{32,128}$`)
	digitsRe  = regexp.MustCompile(`^\d{1,12}$`)
	grantIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	nodeIDRe  = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)
)

// LoadOrCreateSecret resolves the 32-byte HMAC root secret.
// Precedence: explicitSecret (hashed with SHA-256 for v1 Node parity) >
// persisted <stateDir>/secret (mode 0600, created atomically if missing) >
// ephemeral 32 random bytes when stateDir is empty.
func LoadOrCreateSecret(explicitSecret, stateDir string) ([]byte, error) {
	trimmed := strings.TrimSpace(explicitSecret)
	if trimmed != "" {
		sum := sha256.Sum256([]byte(trimmed))
		return sum[:], nil
	}

	dir := strings.TrimSpace(stateDir)
	if dir == "" {
		buf := make([]byte, 32)
		if _, err := rand.Read(buf); err != nil {
			return nil, fmt.Errorf("generate ephemeral secret: %w", err)
		}
		return buf, nil
	}

	secretPath := filepath.Join(dir, "secret")
	if raw, err := os.ReadFile(secretPath); err == nil {
		return parsePersistedSecret(raw)
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("read persisted secret %s: %w", secretPath, err)
	}

	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create state dir %s: %w", dir, err)
	}

	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return nil, fmt.Errorf("generate secret: %w", err)
	}
	hexSecret := hex.EncodeToString(buf)

	tmpSuffix := make([]byte, 8)
	_, _ = rand.Read(tmpSuffix)
	tmpPath := filepath.Join(dir, ".secret.tmp."+hex.EncodeToString(tmpSuffix))
	f, err := os.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, fmt.Errorf("create temp secret file: %w", err)
	}
	if _, err := f.WriteString(hexSecret + "\n"); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return nil, fmt.Errorf("write temp secret file: %w", err)
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return nil, fmt.Errorf("sync temp secret file: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return nil, fmt.Errorf("close temp secret file: %w", err)
	}

	if err := os.Rename(tmpPath, secretPath); err != nil {
		_ = os.Remove(tmpPath)
		// If another instance created secret concurrently, prefer the persisted one.
		if existing, rerr := os.ReadFile(secretPath); rerr == nil {
			return parsePersistedSecret(existing)
		}
		return nil, fmt.Errorf("persist secret %s: %w", secretPath, err)
	}
	return buf, nil
}

func parsePersistedSecret(raw []byte) ([]byte, error) {
	s := strings.TrimSpace(string(raw))
	if s == "" {
		return nil, errors.New("persisted secret file is empty")
	}
	lower := strings.ToLower(s)
	if hex64Re.MatchString(lower) {
		decoded, err := hex.DecodeString(lower)
		if err == nil && len(decoded) == 32 {
			return decoded, nil
		}
	}
	sum := sha256.Sum256([]byte(s))
	return sum[:], nil
}

func DeriveCapKey(serverSecret []byte, fp string) string {
	mac := hmac.New(sha256.New, serverSecret)
	mac.Write([]byte("kiki-relay-cap-v1:" + fp))
	return hex.EncodeToString(mac.Sum(nil))
}

func VerifyBearerToken(headerVal, expected string) bool {
	if expected == "" {
		return true
	}
	fields := strings.Fields(strings.TrimSpace(headerVal))
	if len(fields) != 2 || !strings.EqualFold(fields[0], "Bearer") {
		return false
	}
	actualSum := sha256.Sum256([]byte(fields[1]))
	expectedSum := sha256.Sum256([]byte(expected))
	return hmac.Equal(actualSum[:], expectedSum[:])
}

func VerifyStreamTicket(capKeyHex, fp, ticket string, nowSec int64) bool {
	parts := strings.Split(ticket, ".")
	if len(parts) != 3 {
		return false
	}
	kind, idOrExp, macHex := parts[0], parts[1], strings.ToLower(parts[2])
	if !hex64Re.MatchString(macHex) {
		return false
	}
	capKey, err := hex.DecodeString(capKeyHex)
	if err != nil {
		return false
	}
	macBytes, err := hex.DecodeString(macHex)
	if err != nil {
		return false
	}
	var payload string
	switch kind {
	case "p":
		if !digitsRe.MatchString(idOrExp) {
			return false
		}
		expSec, err := strconv.ParseInt(idOrExp, 10, 64)
		if err != nil || expSec < nowSec || expSec > nowSec+86400 {
			return false
		}
		payload = fmt.Sprintf("pair:%s:%d", fp, expSec)
	case "g":
		if !grantIDRe.MatchString(idOrExp) {
			return false
		}
		payload = fmt.Sprintf("grant:%s:%s", fp, idOrExp)
	default:
		return false
	}
	h := hmac.New(sha256.New, capKey)
	h.Write([]byte(payload))
	return hmac.Equal(macBytes, h.Sum(nil))
}

func VerifyPoolToken(capKeyHex, fp, nonce, ticket, poolToken string) bool {
	lower := strings.ToLower(poolToken)
	if !hex64Re.MatchString(lower) {
		return false
	}
	capKey, err := hex.DecodeString(capKeyHex)
	if err != nil {
		return false
	}
	got, err := hex.DecodeString(lower)
	if err != nil {
		return false
	}
	h := hmac.New(sha256.New, capKey)
	h.Write([]byte("pool:" + fp + ":" + nonce + ":" + ticket))
	return hmac.Equal(got, h.Sum(nil))
}

func derivePeerHMACKey(peerSecret string) []byte {
	sum := sha256.Sum256([]byte("kiki-relay-peer-v2:" + peerSecret))
	return sum[:]
}

// MintIngressAdmissionToken creates a short-lived target/home-scoped transit admission token (`<exp>.<hmac>`).
func MintIngressAdmissionToken(peerSecret, homeNodeID, targetFp string, expSec int64) string {
	h := hmac.New(sha256.New, derivePeerHMACKey(peerSecret))
	h.Write([]byte(fmt.Sprintf("transit:%s:%s:%d", homeNodeID, strings.ToLower(targetFp), expSec)))
	return fmt.Sprintf("%d.%s", expSec, hex.EncodeToString(h.Sum(nil)))
}

// VerifyIngressAdmissionToken validates a short-lived `<exp>.<hmac>` transit admission token.
func VerifyIngressAdmissionToken(peerSecret, homeNodeID, targetFp, iat string, nowSec int64) bool {
	parts := strings.Split(iat, ".")
	if len(parts) != 2 {
		return false
	}
	if !digitsRe.MatchString(parts[0]) {
		return false
	}
	expSec, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || expSec < nowSec || expSec > nowSec+3600 {
		return false
	}
	macHex := strings.ToLower(parts[1])
	if !hex64Re.MatchString(macHex) {
		return false
	}
	got, err := hex.DecodeString(macHex)
	if err != nil {
		return false
	}
	h := hmac.New(sha256.New, derivePeerHMACKey(peerSecret))
	h.Write([]byte(fmt.Sprintf("transit:%s:%s:%d", homeNodeID, strings.ToLower(targetFp), expSec)))
	return hmac.Equal(got, h.Sum(nil))
}

// MintPeerAuthHeader creates a mutually-authenticated inter-relay leg header (`<ts>.<hmac>`).
func MintPeerAuthHeader(peerSecret, fromNodeID, targetFp string, tsSec int64) string {
	h := hmac.New(sha256.New, derivePeerHMACKey(peerSecret))
	h.Write([]byte(fmt.Sprintf("peer:%s:%s:%d", fromNodeID, strings.ToLower(targetFp), tsSec)))
	return fmt.Sprintf("%d.%s", tsSec, hex.EncodeToString(h.Sum(nil)))
}

// VerifyPeerAuthHeader verifies the inter-relay peer authentication header within ±120s skew.
func VerifyPeerAuthHeader(peerSecret, fromNodeID, targetFp, headerVal string, nowSec int64) bool {
	parts := strings.Split(strings.TrimSpace(headerVal), ".")
	if len(parts) != 2 || !digitsRe.MatchString(parts[0]) {
		return false
	}
	tsSec, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil {
		return false
	}
	diff := nowSec - tsSec
	if diff < -120 || diff > 120 {
		return false
	}
	macHex := strings.ToLower(parts[1])
	if !hex64Re.MatchString(macHex) {
		return false
	}
	got, err := hex.DecodeString(macHex)
	if err != nil {
		return false
	}
	h := hmac.New(sha256.New, derivePeerHMACKey(peerSecret))
	h.Write([]byte(fmt.Sprintf("peer:%s:%s:%d", fromNodeID, strings.ToLower(targetFp), tsSec)))
	return hmac.Equal(got, h.Sum(nil))
}

func NormalizeBasePath(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "/" {
		return ""
	}
	trimmed = strings.Trim(trimmed, "/")
	if trimmed == "" {
		return ""
	}
	return "/" + trimmed
}

func CanonicalOriginPath(rawURL string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Host == "" {
		return "", errors.New("invalid url")
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Host)
	port := u.Port()
	if ((scheme == "wss" || scheme == "https") && port == "443") ||
		((scheme == "ws" || scheme == "http") && port == "80") {
		hostname := strings.ToLower(u.Hostname())
		if strings.Contains(hostname, ":") {
			host = "[" + hostname + "]"
		} else {
			host = hostname
		}
	}
	pathname := strings.TrimRight(u.Path, "/")
	if pathname == "/" {
		pathname = ""
	}
	return host + pathname, nil
}

func FormatShareURI(publicURL, label, token, role string) string {
	u, err := url.Parse(strings.TrimSpace(publicURL))
	if err != nil || u.Host == "" {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	insecure := scheme == "ws" || scheme == "http"
	originPath, err := CanonicalOriginPath(publicURL)
	if err != nil {
		return ""
	}
	params := url.Values{}
	if strings.TrimSpace(label) != "" {
		params.Set("name", strings.TrimSpace(label))
	}
	if strings.TrimSpace(token) != "" {
		params.Set("token", strings.TrimSpace(token))
	}
	if role == "backup-only" {
		params.Set("role", "backup-only")
	}
	if insecure {
		params.Set("insecure", "1")
	}
	q := params.Encode()
	if q == "" {
		return "kiki-relay://" + originPath
	}
	return "kiki-relay://" + originPath + "?" + q
}
