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
	return VerifyStreamTicketWithPolicy(capKeyHex, fp, ticket, nowSec, 0, nil)
}

func VerifyStreamTicketWithPolicy(capKeyHex, fp, ticket string, nowSec int64, minGrantEpoch uint64, revokedGrantIDs map[string]struct{}) bool {
	parts := strings.Split(ticket, ".")
	if len(parts) < 3 || len(parts) > 5 {
		return false
	}
	kind := parts[0]
	macHex := strings.ToLower(parts[len(parts)-1])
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
		if len(parts) != 3 {
			return false
		}
		expStr := parts[1]
		if !digitsRe.MatchString(expStr) {
			return false
		}
		expSec, err := strconv.ParseInt(expStr, 10, 64)
		if err != nil || expSec < nowSec || expSec > nowSec+86400 {
			return false
		}
		payload = fmt.Sprintf("pair:%s:%d", fp, expSec)
	case "g":
		grantID := parts[1]
		if !grantIDRe.MatchString(grantID) {
			return false
		}
		if revokedGrantIDs != nil {
			if _, revoked := revokedGrantIDs[grantID]; revoked {
				return false
			}
		}
		switch len(parts) {
		case 3:
			// Legacy 3-part grant (epoch 0, non-expiring): rejected once host bumps minGrantEpoch > 0.
			if minGrantEpoch > 0 {
				return false
			}
			payload = fmt.Sprintf("grant:%s:%s", fp, grantID)
		case 4:
			// Expiring 4-part grant: g.<id>.<expSec>.<mac> (epoch 0).
			if minGrantEpoch > 0 {
				return false
			}
			expStr := parts[2]
			if !digitsRe.MatchString(expStr) {
				return false
			}
			expSec, err := strconv.ParseInt(expStr, 10, 64)
			if err != nil || expSec <= 0 || expSec < nowSec {
				return false
			}
			payload = fmt.Sprintf("grant:%s:%s:%d", fp, grantID, expSec)
		case 5:
			// Epoch + optional expiry 5-part grant: g.<id>.<expSec>.<epoch>.<mac> (expSec=0 means non-expiring).
			expStr, epochStr := parts[2], parts[3]
			if !digitsRe.MatchString(expStr) || !digitsRe.MatchString(epochStr) {
				return false
			}
			expSec, err := strconv.ParseInt(expStr, 10, 64)
			if err != nil || (expSec != 0 && expSec < nowSec) {
				return false
			}
			epoch, err := strconv.ParseUint(epochStr, 10, 64)
			if err != nil || epoch < minGrantEpoch {
				return false
			}
			payload = fmt.Sprintf("grant:%s:%s:%d:%d", fp, grantID, expSec, epoch)
		default:
			return false
		}
	default:
		return false
	}
	h := hmac.New(sha256.New, capKey)
	h.Write([]byte(payload))
	return hmac.Equal(macBytes, h.Sum(nil))
}

// MintGrantTicket mints a grant ticket in legacy 3-part, expiring 4-part, or epoch+expiring 5-part format.
func MintGrantTicket(capKeyHex, fp, grantID string, expSec int64, epoch uint64) (string, error) {
	if !grantIDRe.MatchString(grantID) {
		return "", errors.New("invalid grant id")
	}
	capKey, err := hex.DecodeString(capKeyHex)
	if err != nil {
		return "", err
	}
	h := hmac.New(sha256.New, capKey)
	if epoch > 0 {
		if expSec < 0 {
			expSec = 0
		}
		h.Write([]byte(fmt.Sprintf("grant:%s:%s:%d:%d", fp, grantID, expSec, epoch)))
		return fmt.Sprintf("g.%s.%d.%d.%s", grantID, expSec, epoch, hex.EncodeToString(h.Sum(nil))), nil
	}
	if expSec > 0 {
		h.Write([]byte(fmt.Sprintf("grant:%s:%s:%d", fp, grantID, expSec)))
		return fmt.Sprintf("g.%s.%d.%s", grantID, expSec, hex.EncodeToString(h.Sum(nil))), nil
	}
	h.Write([]byte(fmt.Sprintf("grant:%s:%s", fp, grantID)))
	return fmt.Sprintf("g.%s.%s", grantID, hex.EncodeToString(h.Sum(nil))), nil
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

// MintPeerAuthHeader creates a mutually-authenticated inter-relay leg header (`<ts>.<nonce>.<hmac>`)
// binding the source node, target fingerprint, relay ticket, authenticated end-client IP, timestamp, and nonce.
func MintPeerAuthHeader(peerSecret, fromNodeID, targetFp, rt, clientIP string, tsSec int64, nonce string) string {
	n := strings.ToLower(strings.TrimSpace(nonce))
	if !nonceRe.MatchString(n) {
		var nb [16]byte
		_, _ = rand.Read(nb[:])
		n = hex.EncodeToString(nb[:])
	}
	h := hmac.New(sha256.New, derivePeerHMACKey(peerSecret))
	h.Write([]byte(fmt.Sprintf("peer:%s:%s:%s:%s:%d:%s", fromNodeID, strings.ToLower(targetFp), rt, clientIP, tsSec, n)))
	return fmt.Sprintf("%d.%s.%s", tsSec, n, hex.EncodeToString(h.Sum(nil)))
}

// VerifyPeerAuthHeader verifies the inter-relay peer authentication header within ±120s skew
// and returns the verified nonce for replay caching.
func VerifyPeerAuthHeader(peerSecret, fromNodeID, targetFp, rt, clientIP, headerVal string, nowSec int64) (string, bool) {
	parts := strings.Split(strings.TrimSpace(headerVal), ".")
	if len(parts) != 3 || !digitsRe.MatchString(parts[0]) {
		return "", false
	}
	tsSec, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil {
		return "", false
	}
	diff := nowSec - tsSec
	if diff < -120 || diff > 120 {
		return "", false
	}
	nonce := strings.ToLower(parts[1])
	if !nonceRe.MatchString(nonce) {
		return "", false
	}
	macHex := strings.ToLower(parts[2])
	if !hex64Re.MatchString(macHex) {
		return "", false
	}
	got, err := hex.DecodeString(macHex)
	if err != nil {
		return "", false
	}
	h := hmac.New(sha256.New, derivePeerHMACKey(peerSecret))
	h.Write([]byte(fmt.Sprintf("peer:%s:%s:%s:%s:%d:%s", fromNodeID, strings.ToLower(targetFp), rt, clientIP, tsSec, nonce)))
	if !hmac.Equal(got, h.Sum(nil)) {
		return "", false
	}
	return nonce, true
}

// NormalizeOriginPath normalizes either a full URL (wss://host[:port][/path]) or a bare origin path (host[:port][/path]).
func NormalizeOriginPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("empty origin")
	}
	if strings.Contains(trimmed, "://") {
		return CanonicalOriginPath(trimmed)
	}
	return CanonicalOriginPath("wss://" + trimmed)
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
