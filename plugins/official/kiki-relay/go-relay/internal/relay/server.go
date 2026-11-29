package relay

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gobwas/ws"
)

const (
	defaultBaseWarmPool      = 2
	defaultMaxWarmPool       = 8
	defaultMaxStreamsPerHost = 64
	defaultMaxPendingWaiters = 16
	defaultMaxGlobalStreams  = 2048
	defaultMaxStreamsPerIP   = 32
	defaultRateLimitPerMin   = 120
	defaultIdleShrinkAfter   = 45 * time.Second
	defaultHousekeepInterval = 15 * time.Second
	defaultHeartbeatInterval = 25 * time.Second
	defaultControlReadTTL    = 50 * time.Second
	defaultRegisterTimeout   = 10 * time.Second
	defaultOpenPoolTimeout   = 10 * time.Second
	defaultChallengeWindow   = 120 * time.Second
	defaultNonceReplayTTL    = 60 * time.Second
	maxNonceCacheEntries     = 4096
	controlMaxPayloadBytes   = 65536
	wsStatusTryAgainLater    = ws.StatusCode(1013)
)

type Config struct {
	Host               string
	Port               int
	BasePath           string
	PublicURL          string
	Label              string
	NodeID             string
	Region             string
	HostToken          string
	Secret             string
	StateDir           string
	VerifyURL          string
	TrustProxy         bool
	RequireTicket      bool
	TLSCertFile        string
	TLSKeyFile         string
	STUNHost           string // Empty binds wildcard (all interfaces) when STUNPort > 0
	STUNPort           int    // 0 disables embedded UDP STUN
	STUNRatePerSec     float64
	STUNBurst          float64
	TransitPeers       []TransitPeer
	TransitOpenIngress bool
	TransitTLSConfig   *tls.Config

	// Tuning knobs (defaults applied when <= 0)
	BaseWarmPool      int
	MaxWarmPool       int
	MaxStreamsPerHost int
	MaxPendingWaiters int
	MaxGlobalStreams  int
	MaxStreamsPerIP   int
	RateLimitPerMin   int
	IdleShrinkAfter   time.Duration
	HousekeepInterval time.Duration
	HeartbeatInterval time.Duration
	OpenPoolTimeout   time.Duration
	Logger            *slog.Logger
	NowFn             func() time.Time
}

type bufioReaderWrap struct {
	r *bufio.Reader
}

type idlePoolSocket struct {
	conn       net.Conn
	mu         sync.Mutex
	activated  bool
	addedAt    time.Time
	lastPingAt time.Time
}

type poolWaiter struct {
	ticket string
	ch     chan net.Conn
}

type hostEntry struct {
	fp             string
	capKey         string
	control        net.Conn
	controlMu      sync.Mutex
	lastPing       time.Time
	lastIATRefresh time.Time

	mu             sync.Mutex
	closed         bool
	idlePool       []*idlePoolSocket
	pendingTickets map[string]*poolWaiter
	fifoWaiters    []*poolWaiter
	activeStreams  int
}

func (h *hostEntry) sendControlJSON(v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	h.controlMu.Lock()
	defer h.controlMu.Unlock()
	return writeWSTextFrameLocked(h.control, ws.StateServerSide, data, 5*time.Second)
}

type ipRateBucket struct {
	windowStart time.Time
	count       int
}

type Stats struct {
	RegisteredHosts     int
	WarmSockets         int
	ActiveClientStreams int64
	PendingWaiters      int
}

type Server struct {
	cfg                Config
	log                *slog.Logger
	nowFn              func() time.Time
	serverSecret       []byte
	basePath           string
	configuredOrigin   string
	bbrState       string
	transitPeers   map[string]TransitPeer
	transitPeerIDs []string

	httpServer *http.Server
	listener   net.Listener
	stunServer *STUNServer

	mu            sync.Mutex
	hosts         map[string]*hostEntry
	usedNonces    map[string]time.Time
	ipStreams     map[string]int
	ipRateBuckets map[string]*ipRateBucket
	activeConns   map[net.Conn]struct{}
	globalStreams atomic.Int64

	stopCh   chan struct{}
	stopOnce sync.Once
	wg       sync.WaitGroup
}

func StartServer(cfg Config) (*Server, error) {
	if cfg.Host == "" {
		cfg.Host = "0.0.0.0"
	}
	if cfg.BaseWarmPool <= 0 {
		cfg.BaseWarmPool = defaultBaseWarmPool
	}
	if cfg.MaxWarmPool <= 0 {
		cfg.MaxWarmPool = defaultMaxWarmPool
	}
	if cfg.MaxWarmPool < cfg.BaseWarmPool {
		cfg.MaxWarmPool = cfg.BaseWarmPool
	}
	if cfg.MaxStreamsPerHost <= 0 {
		cfg.MaxStreamsPerHost = defaultMaxStreamsPerHost
	}
	if cfg.MaxPendingWaiters <= 0 {
		cfg.MaxPendingWaiters = defaultMaxPendingWaiters
	}
	if cfg.MaxGlobalStreams <= 0 {
		cfg.MaxGlobalStreams = defaultMaxGlobalStreams
	}
	if cfg.MaxStreamsPerIP <= 0 {
		cfg.MaxStreamsPerIP = defaultMaxStreamsPerIP
	}
	if cfg.RateLimitPerMin <= 0 {
		cfg.RateLimitPerMin = defaultRateLimitPerMin
	}
	if cfg.IdleShrinkAfter <= 0 {
		cfg.IdleShrinkAfter = defaultIdleShrinkAfter
	}
	if cfg.HousekeepInterval <= 0 {
		cfg.HousekeepInterval = defaultHousekeepInterval
	}
	if cfg.HeartbeatInterval <= 0 {
		cfg.HeartbeatInterval = defaultHeartbeatInterval
	}
	if cfg.OpenPoolTimeout <= 0 {
		cfg.OpenPoolTimeout = defaultOpenPoolTimeout
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if cfg.NowFn == nil {
		cfg.NowFn = time.Now
	}

	inferredBasePath := ""
	configuredOrigin := ""
	if strings.TrimSpace(cfg.PublicURL) != "" {
		if u, err := url.Parse(strings.TrimSpace(cfg.PublicURL)); err == nil {
			inferredBasePath = NormalizeBasePath(u.Path)
		}
		if origin, err := CanonicalOriginPath(cfg.PublicURL); err == nil {
			configuredOrigin = origin
		}
	}
	basePath := NormalizeBasePath(cfg.BasePath)
	if basePath == "" && cfg.BasePath == "" {
		basePath = inferredBasePath
	}

	secret, err := LoadOrCreateSecret(cfg.Secret, cfg.StateDir)
	if err != nil {
		return nil, err
	}

	if cfg.NodeID == "" {
		cfg.NodeID = "relay-1"
	}

	peersMap := make(map[string]TransitPeer, len(cfg.TransitPeers))
	peerIDs := make([]string, 0, len(cfg.TransitPeers))
	for _, p := range cfg.TransitPeers {
		peersMap[p.NodeID] = p
		peerIDs = append(peerIDs, p.NodeID)
	}
	sort.Strings(peerIDs)

	s := &Server{
		cfg:              cfg,
		log:              cfg.Logger,
		nowFn:            cfg.NowFn,
		serverSecret:     secret,
		basePath:         basePath,
		configuredOrigin: configuredOrigin,
		bbrState:         ProbeBBRSupport(),
		transitPeers:     peersMap,
		transitPeerIDs:   peerIDs,
		hosts:              make(map[string]*hostEntry),
		usedNonces:         make(map[string]time.Time),
		ipStreams:          make(map[string]int),
		ipRateBuckets:      make(map[string]*ipRateBucket),
		activeConns:        make(map[net.Conn]struct{}),
		stopCh:             make(chan struct{}),
	}

	lc := net.ListenConfig{
		KeepAlive: 30 * time.Second,
		Control:   SocketControl,
	}
	listenAddr := net.JoinHostPort(cfg.Host, fmt.Sprintf("%d", cfg.Port))
	ln, err := lc.Listen(context.Background(), "tcp", listenAddr)
	if err != nil {
		return nil, fmt.Errorf("listen %s: %w", listenAddr, err)
	}

	if cfg.TLSCertFile != "" || cfg.TLSKeyFile != "" {
		cert, err := tls.LoadX509KeyPair(cfg.TLSCertFile, cfg.TLSKeyFile)
		if err != nil {
			_ = ln.Close()
			return nil, fmt.Errorf("load tls cert/key: %w", err)
		}
		tlsCfg := &tls.Config{
			MinVersion:   tls.VersionTLS12,
			Certificates: []tls.Certificate{cert},
			NextProtos:   []string{"http/1.1"},
		}
		ln = tls.NewListener(ln, tlsCfg)
	}
	s.listener = ln

	if cfg.STUNPort > 0 {
		stunAddr := net.JoinHostPort(cfg.STUNHost, fmt.Sprintf("%d", cfg.STUNPort))
		stunSrv, err := StartSTUNServer(stunAddr, cfg.STUNRatePerSec, cfg.STUNBurst)
		if err != nil {
			_ = ln.Close()
			return nil, fmt.Errorf("start stun %s: %w", stunAddr, err)
		}
		s.stunServer = stunSrv
	}

	s.httpServer = &http.Server{
		Handler:           http.HandlerFunc(s.serveHTTP),
		ReadHeaderTimeout: 10 * time.Second,
	}

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		if err := s.httpServer.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			s.log.Error("http serve error", "err", err)
		}
	}()

	s.wg.Add(1)
	go s.housekeepLoop()

	return s, nil
}

func (s *Server) Addr() net.Addr {
	return s.listener.Addr()
}

func (s *Server) Port() int {
	if tcpAddr, ok := s.listener.Addr().(*net.TCPAddr); ok {
		return tcpAddr.Port
	}
	_, portStr, err := net.SplitHostPort(s.listener.Addr().String())
	if err != nil {
		return s.cfg.Port
	}
	var p int
	_, _ = fmt.Sscanf(portStr, "%d", &p)
	return p
}

func (s *Server) STUNPort() int {
	if s.stunServer != nil {
		return s.stunServer.Port()
	}
	return 0
}

func (s *Server) BasePath() string {
	return s.basePath
}

func (s *Server) BBRState() string {
	return s.bbrState
}

func (s *Server) ShareURI() string {
	pub := strings.TrimSpace(s.cfg.PublicURL)
	if pub == "" {
		scheme := "ws"
		if s.cfg.TLSCertFile != "" {
			scheme = "wss"
		}
		host := s.cfg.Host
		if host == "" || host == "0.0.0.0" || host == "::" {
			host = "127.0.0.1"
		}
		pub = fmt.Sprintf("%s://%s%s", scheme, net.JoinHostPort(host, fmt.Sprintf("%d", s.Port())), s.basePath)
	}
	return FormatShareURI(pub, s.cfg.Label, s.cfg.HostToken, "")
}

func (s *Server) Stats() Stats {
	s.mu.Lock()
	defer s.mu.Unlock()
	warm := 0
	waiters := 0
	for _, h := range s.hosts {
		h.mu.Lock()
		warm += len(h.idlePool)
		waiters += len(h.fifoWaiters)
		h.mu.Unlock()
	}
	return Stats{
		RegisteredHosts:     len(s.hosts),
		WarmSockets:         warm,
		ActiveClientStreams: s.globalStreams.Load(),
		PendingWaiters:      waiters,
	}
}

func (s *Server) Stop(ctx context.Context) error {
	s.stopOnce.Do(func() {
		close(s.stopCh)
	})

	s.mu.Lock()
	hostList := make([]*hostEntry, 0, len(s.hosts))
	for _, h := range s.hosts {
		hostList = append(hostList, h)
	}
	s.hosts = make(map[string]*hostEntry)
	conns := make([]net.Conn, 0, len(s.activeConns))
	for c := range s.activeConns {
		conns = append(conns, c)
	}
	s.activeConns = make(map[net.Conn]struct{})
	s.mu.Unlock()

	for _, h := range hostList {
		_ = h.sendControlJSON(map[string]any{"type": "restarting", "reconnectInMs": 1000})
		s.closeHostEntry(h, "server stopping")
	}
	for _, c := range conns {
		_ = c.Close()
	}

	if s.stunServer != nil {
		_ = s.stunServer.Close()
	}
	err := s.httpServer.Shutdown(ctx)
	_ = s.listener.Close()
	s.wg.Wait()
	return err
}

func (s *Server) housekeepLoop() {
	defer s.wg.Done()
	ticker := time.NewTicker(s.cfg.HousekeepInterval)
	defer ticker.Stop()

	for {
		select {
		case <-s.stopCh:
			return
		case <-ticker.C:
			s.runHousekeeping()
		}
	}
}

func (s *Server) runHousekeeping() {
	now := s.nowFn()

	s.mu.Lock()
	for k, exp := range s.usedNonces {
		if !exp.After(now) {
			delete(s.usedNonces, k)
		}
	}
	for ip, bucket := range s.ipRateBuckets {
		if now.Sub(bucket.windowStart) >= 2*time.Minute {
			delete(s.ipRateBuckets, ip)
		}
	}
	hosts := make([]*hostEntry, 0, len(s.hosts))
	for _, h := range s.hosts {
		hosts = append(hosts, h)
	}
	s.mu.Unlock()

	for _, h := range hosts {
		// Control heartbeat ping with bounded write deadline under controlMu
		if now.Sub(h.lastPing) >= s.cfg.HeartbeatInterval {
			h.lastPing = now
			h.controlMu.Lock()
			err := writeWSControlFrameLocked(h.control, ws.StateServerSide, ws.OpPing, nil, 2*time.Second)
			h.controlMu.Unlock()
			if err != nil {
				s.removeAndCloseHost(h, "heartbeat ping failed")
				continue
			}
		}

		// Periodically refresh short-lived transit admission tokens before 1h expiry
		if len(s.transitPeerIDs) > 0 && now.Sub(h.lastIATRefresh) >= 45*time.Minute {
			h.lastIATRefresh = now
			_ = h.sendControlJSON(map[string]any{
				"type":           "transit_refresh",
				"transitIngress": s.buildTransitIngressForHost(h.fp),
			})
		}

		// Shrink idle excess pool sockets older than IdleShrinkAfter + ping remaining idle sockets
		var toClose []*idlePoolSocket
		var toPing []*idlePoolSocket

		h.mu.Lock()
		if !h.closed && len(h.idlePool) > 0 {
			kept := h.idlePool[:0]
			for _, sock := range h.idlePool {
				excess := len(kept) >= s.cfg.BaseWarmPool
				if excess && now.Sub(sock.addedAt) >= s.cfg.IdleShrinkAfter {
					toClose = append(toClose, sock)
					continue
				}
				kept = append(kept, sock)
				if now.Sub(sock.lastPingAt) >= s.cfg.HeartbeatInterval {
					sock.lastPingAt = now
					toPing = append(toPing, sock)
				}
			}
			h.idlePool = kept
		}
		h.mu.Unlock()

		for _, sock := range toClose {
			sock.mu.Lock()
			if !sock.activated {
				sock.activated = true
				_ = writeWSControlFrameLocked(sock.conn, ws.StateServerSide, ws.OpClose, []byte{0x03, 0xe8}, 2*time.Second)
				_ = sock.conn.Close()
			}
			sock.mu.Unlock()
		}
		for _, sock := range toPing {
			sock.mu.Lock()
			if sock.activated {
				sock.mu.Unlock()
				continue
			}
			err := writeWSControlFrameLocked(sock.conn, ws.StateServerSide, ws.OpPing, nil, 2*time.Second)
			sock.mu.Unlock()
			if err != nil {
				_ = sock.conn.Close()
				h.mu.Lock()
				for i, item := range h.idlePool {
					if item == sock {
						h.idlePool = append(h.idlePool[:i], h.idlePool[i+1:]...)
						break
					}
				}
				h.mu.Unlock()
			}
		}
	}
}

func (s *Server) matchRoute(pathname string) (suffix, prefix string, ok bool) {
	if s.basePath != "" && strings.HasPrefix(pathname, s.basePath+"/v1/") {
		return pathname[len(s.basePath):], s.basePath, true
	}
	if strings.HasPrefix(pathname, "/v1/") {
		return pathname, "", true
	}
	return "", "", false
}

func (s *Server) serveHTTP(w http.ResponseWriter, r *http.Request) {
	suffix, prefix, ok := s.matchRoute(r.URL.Path)
	if !ok {
		writeJSONError(w, http.StatusNotFound, "not_found")
		return
	}

	switch suffix {
	case "/v1/probe", "/v1/health":
		s.handleProbe(w, r)
	case "/v1/host":
		s.handleHostUpgrade(w, r, prefix)
	case "/v1/pool":
		s.handlePoolUpgrade(w, r)
	case "/v1/stream":
		s.handleStreamUpgrade(w, r)
	case "/v1/transit":
		s.handleTransitUpgrade(w, r)
	default:
		writeJSONError(w, http.StatusNotFound, "unknown relay endpoint")
	}
}

func (s *Server) handleProbe(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, OPTIONS")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed")
		return
	}

	resp := map[string]any{
		"ok":           true,
		"version":      RelayProtocolVersion,
		"ts":           s.nowFn().UnixMilli(),
		"impl":         "go",
		"nodeId":       s.cfg.NodeID,
		"carriers":     []string{"wss"},
		"bbr":          s.bbrState,
		"transitPeers": s.transitPeerIDs,
	}
	if s.cfg.Region != "" {
		resp["region"] = s.cfg.Region
	}
	if stunPort := s.STUNPort(); stunPort > 0 {
		resp["stunPort"] = stunPort
	}
	body, _ := json.Marshal(resp)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Content-Length", fmt.Sprintf("%d", len(body)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(body)
	}
}

func offersSubprotocol(headerVal, target string) bool {
	for _, part := range strings.Split(headerVal, ",") {
		if strings.TrimSpace(part) == target {
			return true
		}
	}
	return false
}

func (s *Server) resolveAllowedOriginPaths(r *http.Request, prefix string) []string {
	seen := make(map[string]struct{})
	add := func(v string) {
		if v != "" {
			seen[v] = struct{}{}
		}
	}
	add(s.configuredOrigin)

	stripDefaultPort := func(h string) string {
		h = strings.ToLower(strings.TrimSpace(h))
		if strings.HasSuffix(h, ":80") {
			return strings.TrimSuffix(h, ":80")
		}
		if strings.HasSuffix(h, ":443") {
			return strings.TrimSuffix(h, ":443")
		}
		return h
	}

	effPrefix := prefix
	if effPrefix == "" {
		effPrefix = s.basePath
	}

	if host := stripDefaultPort(r.Host); host != "" {
		add(host + effPrefix)
		if prefix != s.basePath {
			add(host + prefix)
		}
	}
	if s.cfg.TrustProxy {
		if xfh := r.Header.Get("X-Forwarded-Host"); xfh != "" {
			first := stripDefaultPort(strings.Split(xfh, ",")[0])
			if first != "" {
				add(first + effPrefix)
				if prefix != s.basePath {
					add(first + prefix)
				}
			}
		}
	}

	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	return out
}

func (s *Server) clientIP(r *http.Request) string {
	if s.cfg.TrustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			first := strings.TrimSpace(strings.Split(xff, ",")[0])
			if first != "" {
				return first
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func (s *Server) admitIP(ip string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ipStreams[ip] >= s.cfg.MaxStreamsPerIP {
		return false
	}
	now := s.nowFn()
	bucket, ok := s.ipRateBuckets[ip]
	if !ok || now.Sub(bucket.windowStart) >= time.Minute {
		bucket = &ipRateBucket{windowStart: now, count: 0}
		s.ipRateBuckets[ip] = bucket
	}
	if bucket.count >= s.cfg.RateLimitPerMin {
		return false
	}
	bucket.count++
	return true
}

func (s *Server) acquireGlobalAndIPStream(ip string) bool {
	for {
		cur := s.globalStreams.Load()
		if cur >= int64(s.cfg.MaxGlobalStreams) {
			return false
		}
		if s.globalStreams.CompareAndSwap(cur, cur+1) {
			break
		}
	}
	s.mu.Lock()
	if s.ipStreams[ip] >= s.cfg.MaxStreamsPerIP {
		s.mu.Unlock()
		s.globalStreams.Add(-1)
		return false
	}
	s.ipStreams[ip]++
	s.mu.Unlock()
	return true
}

func (s *Server) releaseGlobalAndIPStream(ip string) {
	s.globalStreams.Add(-1)
	s.mu.Lock()
	if n := s.ipStreams[ip] - 1; n <= 0 {
		delete(s.ipStreams, ip)
	} else {
		s.ipStreams[ip] = n
	}
	s.mu.Unlock()
}

func (s *Server) handleHostUpgrade(w http.ResponseWriter, r *http.Request, prefix string) {
	if !offersSubprotocol(r.Header.Get("Sec-WebSocket-Protocol"), RelayWSSubprotocol) {
		writeJSONError(w, http.StatusBadRequest, "kiki-relay-v1 subprotocol required")
		return
	}
	if !VerifyBearerToken(r.Header.Get("Authorization"), s.cfg.HostToken) {
		writeJSONError(w, http.StatusUnauthorized, "invalid host token")
		return
	}
	allowedOrigins := s.resolveAllowedOriginPaths(r, prefix)

	upgrader := ws.HTTPUpgrader{
		Protocol: func(proto string) bool {
			return proto == RelayWSSubprotocol
		},
	}
	rawConn, rw, _, err := upgrader.Upgrade(r, w)
	if err != nil {
		return
	}
	var conn net.Conn = rawConn
	if rw != nil {
		conn = wrapBufferedConn(rawConn, rw.Reader)
	}

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		s.serveHostControl(conn, allowedOrigins)
	}()
}

func (s *Server) serveHostControl(conn net.Conn, allowedOrigins []string) {
	var writeMu sync.Mutex
	var nonceBytes [16]byte
	_, _ = rand.Read(nonceBytes[:])
	nonce := hex.EncodeToString(nonceBytes[:])
	challengeTs := s.nowFn().UnixMilli()

	challengePayload, _ := json.Marshal(map[string]any{
		"type":  "challenge",
		"nonce": nonce,
		"ts":    challengeTs,
	})
	_ = conn.SetWriteDeadline(time.Now().Add(defaultRegisterTimeout))
	if err := writeWSTextFrame(conn, &writeMu, ws.StateServerSide, challengePayload); err != nil {
		_ = conn.Close()
		return
	}
	_ = conn.SetWriteDeadline(time.Time{})

	_ = conn.SetReadDeadline(time.Now().Add(defaultRegisterTimeout))
	rawMsg, err := readTextControlMessage(conn, &writeMu, ws.StateServerSide, controlMaxPayloadBytes)
	if err != nil {
		_ = conn.Close()
		return
	}
	_ = conn.SetReadDeadline(time.Time{})

	var reg struct {
		Type      string `json:"type"`
		SpkiDer   string `json:"spkiDer"`
		Signature string `json:"signature"`
	}
	if err := json.Unmarshal(rawMsg, &reg); err != nil || reg.Type != "register" || reg.SpkiDer == "" || reg.Signature == "" {
		writeWSClose(conn, &writeMu, ws.StateServerSide, ws.StatusPolicyViolation, "expected register")
		_ = conn.Close()
		return
	}

	if absInt64(s.nowFn().UnixMilli()-challengeTs) > defaultChallengeWindow.Milliseconds() {
		writeWSClose(conn, &writeMu, ws.StateServerSide, ws.StatusPolicyViolation, "challenge expired")
		_ = conn.Close()
		return
	}

	spkiBuf, err := base64.StdEncoding.DecodeString(reg.SpkiDer)
	if err != nil {
		writeWSClose(conn, &writeMu, ws.StateServerSide, ws.StatusPolicyViolation, "invalid spki")
		_ = conn.Close()
		return
	}
	pubAny, err := x509.ParsePKIXPublicKey(spkiBuf)
	if err != nil {
		writeWSClose(conn, &writeMu, ws.StateServerSide, ws.StatusPolicyViolation, "invalid spki")
		_ = conn.Close()
		return
	}
	ecPub, ok := pubAny.(*ecdsa.PublicKey)
	if !ok || ecPub.Curve != elliptic.P256() {
		writeWSClose(conn, &writeMu, ws.StateServerSide, ws.StatusPolicyViolation, "ec p256 key required")
		_ = conn.Close()
		return
	}
	canonicalSpki, err := x509.MarshalPKIXPublicKey(ecPub)
	if err != nil || !bytes.Equal(canonicalSpki, spkiBuf) {
		writeWSClose(conn, &writeMu, ws.StateServerSide, ws.StatusPolicyViolation, "non-canonical spki")
		_ = conn.Close()
		return
	}

	fpSum := sha256.Sum256(canonicalSpki)
	fp := hex.EncodeToString(fpSum[:])

	sigBuf, err := base64.StdEncoding.DecodeString(reg.Signature)
	if err != nil {
		writeWSClose(conn, &writeMu, ws.StateServerSide, ws.StatusPolicyViolation, "invalid signature")
		_ = conn.Close()
		return
	}

	verified := false
	for _, originPath := range allowedOrigins {
		preimage := fmt.Sprintf("kiki-relay-host-v1:%s:%s:%s:%d", originPath, fp, nonce, challengeTs)
		digest := sha256.Sum256([]byte(preimage))
		if ecdsa.VerifyASN1(ecPub, digest[:], sigBuf) {
			verified = true
			break
		}
	}
	if !verified {
		writeWSClose(conn, &writeMu, ws.StateServerSide, ws.StatusPolicyViolation, "invalid challenge signature")
		_ = conn.Close()
		return
	}

	now := s.nowFn()
	capKey := DeriveCapKey(s.serverSecret, fp)
	entry := &hostEntry{
		fp:             fp,
		capKey:         capKey,
		control:        conn,
		lastPing:       now,
		lastIATRefresh: now,
		pendingTickets: make(map[string]*poolWaiter),
	}

	var superseded *hostEntry
	s.mu.Lock()
	if existing, exists := s.hosts[fp]; exists {
		superseded = existing
	}
	s.hosts[fp] = entry
	s.mu.Unlock()

	if superseded != nil {
		s.closeHostEntry(superseded, "superseded")
	}

	registeredMsg := map[string]any{
		"type":   "registered",
		"fp":     fp,
		"capKey": capKey,
		"nodeId": s.cfg.NodeID,
	}
	if s.cfg.Region != "" {
		registeredMsg["region"] = s.cfg.Region
	}
	if stunPort := s.STUNPort(); stunPort > 0 {
		registeredMsg["stunPort"] = stunPort
	}
	if hints := s.buildTransitIngressForHost(fp); len(hints) > 0 {
		registeredMsg["transitIngress"] = hints
	}
	if err := entry.sendControlJSON(registeredMsg); err != nil {
		s.removeAndCloseHost(entry, "registered send failed")
		return
	}

	// Control read loop: answers JSON ping/pong and refreshes read deadline on any frame.
	defer s.removeAndCloseHost(entry, "host disconnected")
	for {
		_ = conn.SetReadDeadline(time.Now().Add(defaultControlReadTTL))
		hdr, err := ws.ReadHeader(conn)
		if err != nil {
			return
		}
		if !hdr.Masked {
			writeWSClose(conn, &entry.controlMu, ws.StateServerSide, ws.StatusProtocolError, "unmasked frame")
			return
		}
		if hdr.OpCode.IsControl() {
			if hdr.Length > MaxControlPayload {
				return
			}
			var ctrl []byte
			if hdr.Length > 0 {
				ctrl = make([]byte, hdr.Length)
				if _, err := io.ReadFull(conn, ctrl); err != nil {
					return
				}
				ws.Cipher(ctrl, hdr.Mask, 0)
			}
			switch hdr.OpCode {
			case ws.OpPing:
				_ = writeWSControlFrame(conn, &entry.controlMu, ws.StateServerSide, ws.OpPong, ctrl)
			case ws.OpPong:
				// Healthy keepalive ack.
			case ws.OpClose:
				return
			default:
				return
			}
			continue
		}
		if hdr.OpCode != ws.OpText || !hdr.Fin || hdr.Length < 0 || hdr.Length > controlMaxPayloadBytes {
			writeWSClose(conn, &entry.controlMu, ws.StateServerSide, ws.StatusUnsupportedData, "text required on control")
			return
		}
		payload := make([]byte, hdr.Length)
		if hdr.Length > 0 {
			if _, err := io.ReadFull(conn, payload); err != nil {
				return
			}
			ws.Cipher(payload, hdr.Mask, 0)
		}
		var msg struct {
			Type string  `json:"type"`
			Ts   float64 `json:"ts"`
		}
		if err := json.Unmarshal(payload, &msg); err != nil {
			writeWSClose(conn, &entry.controlMu, ws.StateServerSide, ws.StatusPolicyViolation, "invalid json")
			return
		}
		if msg.Type == "ping" {
			tsVal := msg.Ts
			if tsVal == 0 {
				tsVal = float64(s.nowFn().UnixMilli())
			}
			if err := entry.sendControlJSON(map[string]any{"type": "pong", "ts": tsVal}); err != nil {
				return
			}
		}
	}
}

func (s *Server) removeAndCloseHost(entry *hostEntry, reason string) {
	s.mu.Lock()
	if s.hosts[entry.fp] == entry {
		delete(s.hosts, entry.fp)
	}
	s.mu.Unlock()
	s.closeHostEntry(entry, reason)
}

func (s *Server) closeHostEntry(entry *hostEntry, reason string) {
	entry.mu.Lock()
	if entry.closed {
		entry.mu.Unlock()
		return
	}
	entry.closed = true
	idle := entry.idlePool
	entry.idlePool = nil
	waiters := entry.fifoWaiters
	entry.fifoWaiters = nil
	entry.pendingTickets = make(map[string]*poolWaiter)
	entry.mu.Unlock()

	for _, sock := range idle {
		_ = sock.conn.Close()
	}
	for _, w := range waiters {
		close(w.ch)
	}
	writeWSClose(entry.control, &entry.controlMu, ws.StateServerSide, ws.StatusNormalClosure, reason)
	_ = entry.control.Close()
}

func (s *Server) handlePoolUpgrade(w http.ResponseWriter, r *http.Request) {
	if !offersSubprotocol(r.Header.Get("Sec-WebSocket-Protocol"), RelayWSSubprotocol) {
		writeJSONError(w, http.StatusBadRequest, "kiki-relay-v1 subprotocol required")
		return
	}
	if !VerifyBearerToken(r.Header.Get("Authorization"), s.cfg.HostToken) {
		writeJSONError(w, http.StatusUnauthorized, "invalid host token")
		return
	}

	q := r.URL.Query()
	fp := strings.ToLower(strings.TrimSpace(q.Get("fp")))
	nonce := strings.ToLower(strings.TrimSpace(q.Get("nonce")))
	poolToken := strings.TrimSpace(q.Get("poolToken"))
	ticket := strings.TrimSpace(q.Get("ticket"))
	if !hex64Re.MatchString(fp) || !nonceRe.MatchString(nonce) {
		writeJSONError(w, http.StatusBadRequest, "invalid pool parameters")
		return
	}

	capKey := DeriveCapKey(s.serverSecret, fp)
	if !VerifyPoolToken(capKey, fp, nonce, ticket, poolToken) {
		writeJSONError(w, http.StatusForbidden, "invalid pool token")
		return
	}

	now := s.nowFn()
	s.mu.Lock()
	for k, exp := range s.usedNonces {
		if !exp.After(now) {
			delete(s.usedNonces, k)
		}
	}
	nonceKey := fp + ":" + nonce
	if _, seen := s.usedNonces[nonceKey]; seen {
		s.mu.Unlock()
		writeJSONError(w, http.StatusForbidden, "replayed pool nonce")
		return
	}
	entry, registered := s.hosts[fp]
	if !registered {
		s.mu.Unlock()
		writeJSONError(w, http.StatusNotFound, "host not registered")
		return
	}
	if len(s.usedNonces) >= maxNonceCacheEntries {
		for k := range s.usedNonces {
			delete(s.usedNonces, k)
			if len(s.usedNonces) < maxNonceCacheEntries {
				break
			}
		}
	}
	s.usedNonces[nonceKey] = now.Add(defaultNonceReplayTTL)
	s.mu.Unlock()

	upgrader := ws.HTTPUpgrader{
		Protocol: func(proto string) bool {
			return proto == RelayWSSubprotocol
		},
	}
	rawConn, rw, _, err := upgrader.Upgrade(r, w)
	if err != nil {
		return
	}
	var poolConn net.Conn = rawConn
	if rw != nil {
		poolConn = wrapBufferedConn(rawConn, rw.Reader)
	}

	s.registerPoolSocket(entry, poolConn, ticket)
}

func (s *Server) registerPoolSocket(entry *hostEntry, poolConn net.Conn, ticket string) {
	entry.mu.Lock()
	if entry.closed {
		entry.mu.Unlock()
		_ = poolConn.Close()
		return
	}

	// 1. Direct ticket match waiter
	if ticket != "" {
		if waiter, ok := entry.pendingTickets[ticket]; ok {
			delete(entry.pendingTickets, ticket)
			removeWaiterFromFIFO(&entry.fifoWaiters, waiter)
			entry.mu.Unlock()
			select {
			case waiter.ch <- poolConn:
			default:
				_ = poolConn.Close()
			}
			return
		}
	}

	// 2. FIFO waiter
	if len(entry.fifoWaiters) > 0 {
		waiter := entry.fifoWaiters[0]
		entry.fifoWaiters = entry.fifoWaiters[1:]
		delete(entry.pendingTickets, waiter.ticket)
		entry.mu.Unlock()
		select {
		case waiter.ch <- poolConn:
		default:
			_ = poolConn.Close()
		}
		return
	}

	// 3. Push to bounded idle pool (evicting oldest if full)
	var dropped []*idlePoolSocket
	for len(entry.idlePool) >= s.cfg.MaxWarmPool {
		dropped = append(dropped, entry.idlePool[0])
		entry.idlePool = entry.idlePool[1:]
	}
	now := s.nowFn()
	entry.idlePool = append(entry.idlePool, &idlePoolSocket{
		conn:       poolConn,
		addedAt:    now,
		lastPingAt: now,
	})
	entry.mu.Unlock()

	for _, d := range dropped {
		writeWSClose(d.conn, &d.mu, ws.StateServerSide, ws.StatusNormalClosure, "pool full")
		_ = d.conn.Close()
	}
}

func (s *Server) handleStreamUpgrade(w http.ResponseWriter, r *http.Request) {
	if rawSub := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Protocol")); rawSub != "" {
		if !offersSubprotocol(rawSub, RelayWSSubprotocol) {
			writeJSONError(w, http.StatusBadRequest, "unsupported subprotocol")
			return
		}
	}

	clientIP := s.clientIP(r)
	if !s.admitIP(clientIP) {
		writeJSONError(w, http.StatusTooManyRequests, "rate limit exceeded")
		return
	}

	q := r.URL.Query()
	targetFp := strings.ToLower(strings.TrimSpace(q.Get("target")))
	if !hex64Re.MatchString(targetFp) {
		writeJSONError(w, http.StatusBadRequest, "invalid target fingerprint")
		return
	}

	if hopStatus, hopErr := s.verifyIncomingTransitHop(r, targetFp); hopErr != nil {
		writeJSONError(w, hopStatus, hopErr.Error())
		return
	}

	rt := strings.TrimSpace(q.Get("rt"))
	if s.cfg.RequireTicket {
		capKey := DeriveCapKey(s.serverSecret, targetFp)
		if !VerifyStreamTicket(capKey, targetFp, rt, s.nowFn().Unix()) {
			if s.cfg.VerifyURL == "" || rt == "" || !s.verifyViaWebhook(r.Context(), targetFp, rt) {
				writeJSONError(w, http.StatusForbidden, "invalid or missing relay ticket")
				return
			}
		}
	}

	s.mu.Lock()
	entry, ok := s.hosts[targetFp]
	s.mu.Unlock()
	if !ok {
		writeJSONError(w, http.StatusBadGateway, "target host offline")
		return
	}

	// Enforce per-host stream & pending waiter limits before upgrading.
	entry.mu.Lock()
	if entry.closed {
		entry.mu.Unlock()
		writeJSONError(w, http.StatusBadGateway, "target host offline")
		return
	}
	if entry.activeStreams >= s.cfg.MaxStreamsPerHost {
		entry.mu.Unlock()
		writeJSONError(w, http.StatusServiceUnavailable, "host stream limit reached")
		return
	}
	if len(entry.idlePool) == 0 && len(entry.fifoWaiters) >= s.cfg.MaxPendingWaiters {
		entry.mu.Unlock()
		writeJSONError(w, http.StatusServiceUnavailable, "host pending waiter limit reached")
		return
	}
	entry.activeStreams++
	entry.mu.Unlock()

	if !s.acquireGlobalAndIPStream(clientIP) {
		entry.mu.Lock()
		entry.activeStreams--
		entry.mu.Unlock()
		writeJSONError(w, http.StatusServiceUnavailable, "stream capacity reached")
		return
	}

	releaseAll := func() {
		s.releaseGlobalAndIPStream(clientIP)
		entry.mu.Lock()
		entry.activeStreams--
		entry.mu.Unlock()
	}

	upgrader := ws.HTTPUpgrader{
		Protocol: func(proto string) bool {
			return proto == RelayWSSubprotocol
		},
	}
	rawClient, rw, _, err := upgrader.Upgrade(r, w)
	if err != nil {
		releaseAll()
		return
	}
	var clientConn net.Conn = rawClient
	if rw != nil {
		clientConn = wrapBufferedConn(rawClient, rw.Reader)
	}

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer releaseAll()
		s.dispatchClientStream(entry, clientConn)
	}()
}

func (s *Server) trackConn(c net.Conn) {
	s.mu.Lock()
	s.activeConns[c] = struct{}{}
	s.mu.Unlock()
}

func (s *Server) untrackConn(c net.Conn) {
	s.mu.Lock()
	delete(s.activeConns, c)
	s.mu.Unlock()
}

func (s *Server) dispatchClientStream(entry *hostEntry, clientConn net.Conn) {
	s.trackConn(clientConn)
	defer s.untrackConn(clientConn)
	// 1. Try 0ms warm pool handoff
	for {
		entry.mu.Lock()
		if entry.closed {
			entry.mu.Unlock()
			var mu sync.Mutex
			writeWSClose(clientConn, &mu, ws.StateServerSide, wsStatusTryAgainLater, "host offline")
			_ = clientConn.Close()
			return
		}
		if len(entry.idlePool) == 0 {
			entry.mu.Unlock()
			break
		}
		candidate := entry.idlePool[0]
		entry.idlePool = entry.idlePool[1:]
		entry.mu.Unlock()

		activateMsg := []byte(`{"type":"activate"}`)
		candidate.mu.Lock()
		if candidate.activated {
			candidate.mu.Unlock()
			continue
		}
		candidate.activated = true
		err := writeWSTextFrameLocked(candidate.conn, ws.StateServerSide, activateMsg, 3*time.Second)
		candidate.mu.Unlock()
		if err != nil {
			_ = candidate.conn.Close()
			continue
		}

		// Notify host to replenish 1 warm pool socket (v1 compatible)
		_ = entry.sendControlJSON(map[string]any{"type": "replenish", "need": 1})
		s.trackConn(candidate.conn)
		defer s.untrackConn(candidate.conn)
		PumpWebSockets(clientConn, ws.StateServerSide, candidate.conn, ws.StateServerSide)
		return
	}

	// 2. Adaptive burst miss: enqueue waiter & send {"type":"open","ticket":"...","count":N}
	var ticketBytes [16]byte
	_, _ = rand.Read(ticketBytes[:])
	openTicket := hex.EncodeToString(ticketBytes[:])
	waiter := &poolWaiter{
		ticket: openTicket,
		ch:     make(chan net.Conn, 1),
	}

	entry.mu.Lock()
	if entry.closed || len(entry.fifoWaiters) >= s.cfg.MaxPendingWaiters {
		entry.mu.Unlock()
		var mu sync.Mutex
		writeWSClose(clientConn, &mu, ws.StateServerSide, wsStatusTryAgainLater, "host waiter limit reached")
		_ = clientConn.Close()
		return
	}
	entry.pendingTickets[openTicket] = waiter
	entry.fifoWaiters = append(entry.fifoWaiters, waiter)
	desiredCount := len(entry.fifoWaiters)
	if desiredCount < 1 {
		desiredCount = 1
	}
	if desiredCount > s.cfg.MaxWarmPool {
		desiredCount = s.cfg.MaxWarmPool
	}
	entry.mu.Unlock()

	if err := entry.sendControlJSON(map[string]any{
		"type":   "open",
		"ticket": openTicket,
		"count":  desiredCount,
	}); err != nil {
		entry.mu.Lock()
		delete(entry.pendingTickets, openTicket)
		removeWaiterFromFIFO(&entry.fifoWaiters, waiter)
		entry.mu.Unlock()
		var mu sync.Mutex
		writeWSClose(clientConn, &mu, ws.StateServerSide, wsStatusTryAgainLater, "host control error")
		_ = clientConn.Close()
		return
	}

	timer := time.NewTimer(s.cfg.OpenPoolTimeout)
	defer timer.Stop()

	select {
	case poolConn, ok := <-waiter.ch:
		if !ok || poolConn == nil {
			var mu sync.Mutex
			writeWSClose(clientConn, &mu, ws.StateServerSide, wsStatusTryAgainLater, "host disconnected")
			_ = clientConn.Close()
			return
		}
		var poolMu sync.Mutex
		_ = poolConn.SetWriteDeadline(time.Now().Add(3 * time.Second))
		err := writeWSTextFrame(poolConn, &poolMu, ws.StateServerSide, []byte(`{"type":"activate"}`))
		_ = poolConn.SetWriteDeadline(time.Time{})
		if err != nil {
			_ = poolConn.Close()
			var mu sync.Mutex
			writeWSClose(clientConn, &mu, ws.StateServerSide, ws.StatusInternalServerError, "pool activate failed")
			_ = clientConn.Close()
			return
		}
		s.trackConn(poolConn)
		defer s.untrackConn(poolConn)
		PumpWebSockets(clientConn, ws.StateServerSide, poolConn, ws.StateServerSide)

	case <-timer.C:
		entry.mu.Lock()
		delete(entry.pendingTickets, openTicket)
		removeWaiterFromFIFO(&entry.fifoWaiters, waiter)
		entry.mu.Unlock()
		// Drain if a socket raced onto waiter.ch
		select {
		case extra, ok := <-waiter.ch:
			if ok && extra != nil {
				_ = extra.Close()
			}
		default:
		}
		var mu sync.Mutex
		writeWSClose(clientConn, &mu, ws.StateServerSide, wsStatusTryAgainLater, "relay pool timeout")
		_ = clientConn.Close()

	case <-s.stopCh:
		var mu sync.Mutex
		writeWSClose(clientConn, &mu, ws.StateServerSide, ws.StatusGoingAway, "server stopping")
		_ = clientConn.Close()
	}
}

func (s *Server) verifyViaWebhook(ctx context.Context, targetFp, ticket string) bool {
	body, _ := json.Marshal(map[string]string{
		"target": targetFp,
		"ticket": ticket,
	})
	reqCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, s.cfg.VerifyURL, bytes.NewReader(body))
	if err != nil {
		return false
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return false
	}
	var out struct {
		OK bool `json:"ok"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&out); err != nil {
		return false
	}
	return out.OK
}

func removeWaiterFromFIFO(slice *[]*poolWaiter, target *poolWaiter) {
	s := *slice
	for i, w := range s {
		if w == target {
			*slice = append(s[:i], s[i+1:]...)
			return
		}
	}
}

func writeJSONError(w http.ResponseWriter, statusCode int, message string) {
	payload, _ := json.Marshal(map[string]any{
		"ok":    false,
		"error": message,
	})
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", fmt.Sprintf("%d", len(payload)))
	w.WriteHeader(statusCode)
	_, _ = w.Write(payload)
}

func absInt64(v int64) int64 {
	if v < 0 {
		return -v
	}
	return v
}
