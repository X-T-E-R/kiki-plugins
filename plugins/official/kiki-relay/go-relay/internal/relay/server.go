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
	"net/netip"
	"net/url"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gobwas/ws"
)

const (
	defaultBaseWarmPool        = 2
	defaultMaxWarmPool         = 8
	defaultMaxStreamsPerHost   = 64
	defaultMaxPendingWaiters   = 16
	defaultMaxGlobalStreams    = 2048
	defaultMaxStreamsPerIP     = 32
	defaultRateLimitPerMin     = 120
	defaultMaxHosts            = 1024
	defaultMaxHostsPerIP       = 32
	defaultMaxPreRegisterConns = 64
	defaultMaxIPRateBuckets    = 8192
	maxRevokedGrantsPerHost    = 1024
	defaultIdleShrinkAfter     = 45 * time.Second
	defaultHousekeepInterval   = 15 * time.Second
	defaultHeartbeatInterval   = 25 * time.Second
	defaultControlReadTTL      = 50 * time.Second
	defaultRegisterTimeout     = 5 * time.Second
	defaultOpenPoolTimeout     = 10 * time.Second
	defaultChallengeWindow     = 120 * time.Second
	defaultNonceReplayTTL      = 60 * time.Second
	maxNonceCacheEntries       = 4096
	controlMaxPayloadBytes     = 65536
	wsStatusTryAgainLater      = ws.StatusCode(1013)
)

type Config struct {
	Host               string
	Port               int
	BasePath           string
	PublicURL            string
	AllowedOrigins       []string
	Label                string
	NodeID               string
	Region               string
	HostToken            string
	Secret               string
	StateDir             string
	VerifyURL            string
	TrustProxy           bool
	TrustedProxyHops     int
	RequireTicket        bool
	TLSCertFile          string
	TLSKeyFile           string
	STUNHost             string // Empty binds wildcard (all interfaces) when STUNPort > 0
	STUNPort             int    // 0 disables embedded UDP STUN
	STUNRatePerSec       float64
	STUNBurst            float64
	STUNGlobalRatePerSec float64
	STUNGlobalBurst      float64
	TransitPeers         []TransitPeer
	TransitOpenIngress   bool
	TransitTLSConfig     *tls.Config

	// Tuning knobs (defaults applied when <= 0)
	BaseWarmPool        int
	MaxWarmPool         int
	MaxStreamsPerHost   int
	MaxPendingWaiters   int
	MaxGlobalStreams    int
	MaxStreamsPerIP     int
	RateLimitPerMin     int
	MaxHosts            int
	MaxHostsPerIP       int
	MaxPreRegisterConns int
	MaxIPRateBuckets    int
	RegisterTimeout     time.Duration
	IdleShrinkAfter     time.Duration
	HousekeepInterval   time.Duration
	HeartbeatInterval   time.Duration
	OpenPoolTimeout     time.Duration
	Logger              *slog.Logger
	NowFn               func() time.Time
}

type bufioReaderWrap struct {
	r *bufio.Reader
}

type idlePoolSocket struct {
	conn       net.Conn
	br         *bufio.Reader
	mu         sync.Mutex
	activated  bool
	dead       bool
	addedAt    time.Time
	lastPingAt time.Time
	watchDone  chan struct{}
}

type poolWaiter struct {
	ticket string
	ch     chan net.Conn
	done   bool
}

type hostEntry struct {
	fp             string
	clientIP       string
	capKey         string
	control        net.Conn
	controlMu      sync.Mutex
	lastPing       time.Time
	lastIATRefresh time.Time

	mu              sync.Mutex
	closed          bool
	minGrantEpoch   uint64
	revokedGrantIDs map[string]struct{}
	idlePool        []*idlePoolSocket
	pendingTickets  map[string]*poolWaiter
	fifoWaiters     []*poolWaiter
	activeStreams   int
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
	cfg               Config
	log               *slog.Logger
	nowFn             func() time.Time
	serverSecret      []byte
	basePath          string
	configuredOrigin  string
	configuredOrigins []string
	bbrState          string
	transitPeers      map[string]TransitPeer
	transitPeerIDs    []string

	httpServer *http.Server
	listener   net.Listener
	stunServer *STUNServer

	preRegSem      chan struct{}
	maxPreRegPerIP int

	mu            sync.Mutex
	hosts         map[string]*hostEntry
	ipHosts       map[string]int
	ipPreReg      map[string]int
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
	if cfg.MaxHosts <= 0 {
		cfg.MaxHosts = defaultMaxHosts
	}
	if cfg.MaxHostsPerIP <= 0 {
		cfg.MaxHostsPerIP = defaultMaxHostsPerIP
	}
	if cfg.MaxPreRegisterConns <= 0 {
		cfg.MaxPreRegisterConns = defaultMaxPreRegisterConns
	}
	if cfg.MaxIPRateBuckets <= 0 {
		cfg.MaxIPRateBuckets = defaultMaxIPRateBuckets
	}
	if cfg.TrustedProxyHops <= 0 {
		cfg.TrustedProxyHops = 1
	}
	if cfg.RegisterTimeout <= 0 {
		cfg.RegisterTimeout = defaultRegisterTimeout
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
	configuredOriginSet := make(map[string]struct{})
	configuredOrigins := make([]string, 0, 1+len(cfg.AllowedOrigins))
	addConfiguredOrigin := func(v string) {
		if v == "" {
			return
		}
		if _, dup := configuredOriginSet[v]; !dup {
			configuredOriginSet[v] = struct{}{}
			configuredOrigins = append(configuredOrigins, v)
		}
	}
	if strings.TrimSpace(cfg.PublicURL) != "" {
		if u, err := url.Parse(strings.TrimSpace(cfg.PublicURL)); err == nil {
			inferredBasePath = NormalizeBasePath(u.Path)
		}
		if origin, err := CanonicalOriginPath(cfg.PublicURL); err == nil {
			configuredOrigin = origin
			addConfiguredOrigin(origin)
		}
	}
	for _, rawAllowed := range cfg.AllowedOrigins {
		if origin, err := NormalizeOriginPath(rawAllowed); err == nil {
			addConfiguredOrigin(origin)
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

	maxPreRegPerIP := 16
	if cfg.MaxPreRegisterConns < maxPreRegPerIP {
		maxPreRegPerIP = cfg.MaxPreRegisterConns
	}
	if maxPreRegPerIP < 1 {
		maxPreRegPerIP = 1
	}

	s := &Server{
		cfg:               cfg,
		log:               cfg.Logger,
		nowFn:             cfg.NowFn,
		serverSecret:      secret,
		basePath:          basePath,
		configuredOrigin:  configuredOrigin,
		configuredOrigins: configuredOrigins,
		bbrState:          ProbeBBRSupport(),
		transitPeers:      peersMap,
		transitPeerIDs:    peerIDs,
		preRegSem:         make(chan struct{}, cfg.MaxPreRegisterConns),
		maxPreRegPerIP:    maxPreRegPerIP,
		hosts:             make(map[string]*hostEntry),
		ipHosts:           make(map[string]int),
		ipPreReg:          make(map[string]int),
		usedNonces:        make(map[string]time.Time),
		ipStreams:         make(map[string]int),
		ipRateBuckets:     make(map[string]*ipRateBucket),
		activeConns:       make(map[net.Conn]struct{}),
		stopCh:            make(chan struct{}),
	}

	if len(s.configuredOrigins) == 0 && !isLoopbackBindHost(cfg.Host) {
		s.log.Warn("RELAY_PUBLIC_URL is not configured on non-loopback bind; host challenge origin falls back to request Host header. Set PublicURL/--public-url in production.", "host", cfg.Host)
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
		stunSrv, err := StartSTUNServerWithGlobal(stunAddr, cfg.STUNRatePerSec, cfg.STUNBurst, cfg.STUNGlobalRatePerSec, cfg.STUNGlobalBurst)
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
	s.ipHosts = make(map[string]int)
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
		if now.Sub(bucket.windowStart) >= time.Minute {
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
			if !sock.activated && !sock.dead {
				sock.dead = true
				sock.activated = true
				_ = writeWSControlFrameLocked(sock.conn, ws.StateServerSide, ws.OpClose, []byte{0x03, 0xe8}, 2*time.Second)
				s.closeTrackedConn(sock.conn)
			}
			sock.mu.Unlock()
		}
		for _, sock := range toPing {
			sock.mu.Lock()
			if sock.activated || sock.dead {
				sock.mu.Unlock()
				continue
			}
			err := writeWSControlFrameLocked(sock.conn, ws.StateServerSide, ws.OpPing, nil, 2*time.Second)
			if err != nil {
				sock.dead = true
				sock.activated = true
			}
			sock.mu.Unlock()
			if err != nil {
				s.closeTrackedConn(sock.conn)
				removeIdlePoolSocket(h, sock)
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
	// Strict origin binding when PublicURL or explicit AllowedOrigins is configured:
	// ignore attacker-controlled Host and X-Forwarded-Host headers completely.
	if len(s.configuredOrigins) > 0 {
		return s.configuredOrigins
	}

	seen := make(map[string]struct{})
	add := func(v string) {
		if v != "" {
			seen[v] = struct{}{}
		}
	}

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
			parts := strings.Split(xfh, ",")
			last := stripDefaultPort(parts[len(parts)-1])
			if last != "" {
				add(last + effPrefix)
				if prefix != s.basePath {
					add(last + prefix)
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

func isLoopbackBindHost(host string) bool {
	bare := strings.ToLower(strings.Trim(strings.TrimSpace(host), "[]"))
	if bare == "localhost" {
		return true
	}
	addr, err := netip.ParseAddr(bare)
	if err != nil {
		return false
	}
	return addr.Unmap().IsLoopback()
}

func normalizeIPString(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 64 {
		return "", false
	}
	if host, _, err := net.SplitHostPort(trimmed); err == nil {
		trimmed = host
	}
	trimmed = strings.Trim(trimmed, "[]")
	addr, err := netip.ParseAddr(trimmed)
	if err != nil {
		return "", false
	}
	return addr.Unmap().String(), true
}

func extractRightmostXFF(headers []string, trustedHops int) (string, bool) {
	if trustedHops <= 0 {
		trustedHops = 1
	}
	// Walk header values from right to left without splitting huge untrusted prefixes.
	const maxScanBytes = 4096
	const maxEntries = 32
	seen := 0
	var fallback string
	for hi := len(headers) - 1; hi >= 0 && seen < maxEntries; hi-- {
		h := headers[hi]
		if len(h) > maxScanBytes {
			h = h[len(h)-maxScanBytes:]
		}
		end := len(h)
		for i := len(h) - 1; i >= -1 && seen < maxEntries; i-- {
			if i == -1 || h[i] == ',' {
				token := strings.TrimSpace(h[i+1 : end])
				end = i
				if token == "" {
					continue
				}
				seen++
				norm, ok := normalizeIPString(token)
				if !ok {
					if seen == trustedHops {
						return "", false
					}
					continue
				}
				if seen == trustedHops {
					return norm, true
				}
				fallback = norm
			}
		}
	}
	if fallback != "" {
		return fallback, true
	}
	return "", false
}

func (s *Server) clientIP(r *http.Request) string {
	if s.cfg.TrustProxy {
		if vals := r.Header.Values("X-Forwarded-For"); len(vals) > 0 {
			if ip, ok := extractRightmostXFF(vals, s.cfg.TrustedProxyHops); ok {
				return ip
			}
		}
	}
	if ip, ok := normalizeIPString(r.RemoteAddr); ok {
		return ip
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func (s *Server) admitIPRateLocked(ip string, now time.Time) bool {
	bucket, ok := s.ipRateBuckets[ip]
	if !ok {
		if len(s.ipRateBuckets) >= s.cfg.MaxIPRateBuckets {
			for k, b := range s.ipRateBuckets {
				if now.Sub(b.windowStart) >= time.Minute {
					delete(s.ipRateBuckets, k)
				}
			}
			if len(s.ipRateBuckets) >= s.cfg.MaxIPRateBuckets {
				return false
			}
		}
		s.ipRateBuckets[ip] = &ipRateBucket{windowStart: now, count: 1}
		return true
	}
	if now.Sub(bucket.windowStart) >= time.Minute {
		bucket.windowStart = now
		bucket.count = 1
		return true
	}
	if bucket.count >= s.cfg.RateLimitPerMin {
		return false
	}
	bucket.count++
	return true
}

func (s *Server) admitIPRate(ip string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.admitIPRateLocked(ip, s.nowFn())
}

func (s *Server) admitIP(ip string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ipStreams[ip] >= s.cfg.MaxStreamsPerIP {
		return false
	}
	return s.admitIPRateLocked(ip, s.nowFn())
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
	clientIP := s.clientIP(r)
	if !s.admitIPRate(clientIP) {
		writeJSONError(w, http.StatusTooManyRequests, "rate limit exceeded")
		return
	}
	select {
	case s.preRegSem <- struct{}{}:
	default:
		writeJSONError(w, http.StatusServiceUnavailable, "too many pending host registrations")
		return
	}
	s.mu.Lock()
	if s.ipPreReg[clientIP] >= s.maxPreRegPerIP {
		s.mu.Unlock()
		<-s.preRegSem
		writeJSONError(w, http.StatusServiceUnavailable, "too many pending host registrations")
		return
	}
	s.ipPreReg[clientIP]++
	s.mu.Unlock()

	var preRegOnce sync.Once
	releasePreReg := func() {
		preRegOnce.Do(func() {
			s.mu.Lock()
			if n := s.ipPreReg[clientIP] - 1; n <= 0 {
				delete(s.ipPreReg, clientIP)
			} else {
				s.ipPreReg[clientIP] = n
			}
			s.mu.Unlock()
			<-s.preRegSem
		})
	}

	allowedOrigins := s.resolveAllowedOriginPaths(r, prefix)

	upgrader := ws.HTTPUpgrader{
		Protocol: func(proto string) bool {
			return proto == RelayWSSubprotocol
		},
	}
	rawConn, rw, _, err := upgrader.Upgrade(r, w)
	if err != nil {
		releasePreReg()
		return
	}
	var conn net.Conn = rawConn
	if rw != nil {
		conn = wrapBufferedConn(rawConn, rw.Reader)
	}
	s.trackConn(conn)

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer releasePreReg()
		defer s.untrackConn(conn)
		s.serveHostControl(conn, clientIP, allowedOrigins, releasePreReg)
	}()
}

func (s *Server) serveHostControl(conn net.Conn, clientIP string, allowedOrigins []string, releasePreReg func()) {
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
	_ = conn.SetWriteDeadline(time.Now().Add(s.cfg.RegisterTimeout))
	if err := writeWSTextFrame(conn, &writeMu, ws.StateServerSide, challengePayload); err != nil {
		_ = conn.Close()
		return
	}
	_ = conn.SetWriteDeadline(time.Time{})

	_ = conn.SetReadDeadline(time.Now().Add(s.cfg.RegisterTimeout))
	rawMsg, err := readTextControlMessage(conn, &writeMu, ws.StateServerSide, controlMaxPayloadBytes)
	if err != nil {
		_ = conn.Close()
		return
	}
	_ = conn.SetReadDeadline(time.Time{})

	var reg struct {
		Type          string `json:"type"`
		SpkiDer       string `json:"spkiDer"`
		Signature     string `json:"signature"`
		MinGrantEpoch uint64 `json:"minGrantEpoch"`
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
		fp:              fp,
		clientIP:        clientIP,
		capKey:          capKey,
		control:         conn,
		lastPing:        now,
		lastIATRefresh:  now,
		minGrantEpoch:   reg.MinGrantEpoch,
		revokedGrantIDs: make(map[string]struct{}),
		pendingTickets:  make(map[string]*poolWaiter),
	}

	var superseded *hostEntry
	s.mu.Lock()
	if existing, exists := s.hosts[fp]; exists {
		if existing.clientIP != clientIP && s.ipHosts[clientIP] >= s.cfg.MaxHostsPerIP {
			s.mu.Unlock()
			writeWSClose(conn, &writeMu, ws.StateServerSide, wsStatusTryAgainLater, "host per-ip limit reached")
			_ = conn.Close()
			return
		}
		superseded = existing
		if n := s.ipHosts[existing.clientIP] - 1; n <= 0 {
			delete(s.ipHosts, existing.clientIP)
		} else {
			s.ipHosts[existing.clientIP] = n
		}
	} else {
		if len(s.hosts) >= s.cfg.MaxHosts {
			s.mu.Unlock()
			writeWSClose(conn, &writeMu, ws.StateServerSide, wsStatusTryAgainLater, "max hosts limit reached")
			_ = conn.Close()
			return
		}
		if s.ipHosts[clientIP] >= s.cfg.MaxHostsPerIP {
			s.mu.Unlock()
			writeWSClose(conn, &writeMu, ws.StateServerSide, wsStatusTryAgainLater, "host per-ip limit reached")
			_ = conn.Close()
			return
		}
	}
	s.hosts[fp] = entry
	s.ipHosts[clientIP]++
	s.mu.Unlock()

	// Registration succeeded; release the pre-register concurrency slot immediately.
	releasePreReg()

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

	// Control read loop: answers JSON ping/pong, grant revocation, and refreshes read deadline on any frame.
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
			Type     string  `json:"type"`
			Ts       float64 `json:"ts"`
			MinEpoch uint64  `json:"minEpoch"`
			GrantID  string  `json:"grantId"`
		}
		if err := json.Unmarshal(payload, &msg); err != nil {
			writeWSClose(conn, &entry.controlMu, ws.StateServerSide, ws.StatusPolicyViolation, "invalid json")
			return
		}
		switch msg.Type {
		case "ping":
			tsVal := msg.Ts
			if tsVal == 0 {
				tsVal = float64(s.nowFn().UnixMilli())
			}
			if err := entry.sendControlJSON(map[string]any{"type": "pong", "ts": tsVal}); err != nil {
				return
			}
		case "revoke_grants":
			entry.mu.Lock()
			if msg.MinEpoch > entry.minGrantEpoch {
				entry.minGrantEpoch = msg.MinEpoch
			}
			effectiveEpoch := entry.minGrantEpoch
			entry.mu.Unlock()
			if err := entry.sendControlJSON(map[string]any{"type": "grants_revoked", "minEpoch": effectiveEpoch}); err != nil {
				return
			}
		case "revoke_grant":
			if grantIDRe.MatchString(msg.GrantID) {
				entry.mu.Lock()
				if len(entry.revokedGrantIDs) < maxRevokedGrantsPerHost {
					entry.revokedGrantIDs[msg.GrantID] = struct{}{}
				}
				entry.mu.Unlock()
				if err := entry.sendControlJSON(map[string]any{"type": "grant_revoked", "grantId": msg.GrantID}); err != nil {
					return
				}
			}
		}
	}
}

func (s *Server) removeAndCloseHost(entry *hostEntry, reason string) {
	s.mu.Lock()
	if s.hosts[entry.fp] == entry {
		delete(s.hosts, entry.fp)
		if n := s.ipHosts[entry.clientIP] - 1; n <= 0 {
			delete(s.ipHosts, entry.clientIP)
		} else {
			s.ipHosts[entry.clientIP] = n
		}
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
	for _, w := range waiters {
		if !w.done {
			w.done = true
			close(w.ch)
		}
	}
	entry.mu.Unlock()

	for _, sock := range idle {
		sock.mu.Lock()
		sock.dead = true
		sock.activated = true
		sock.mu.Unlock()
		s.closeTrackedConn(sock.conn)
	}
	writeWSClose(entry.control, &entry.controlMu, ws.StateServerSide, ws.StatusNormalClosure, reason)
	s.closeTrackedConn(entry.control)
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
	if !s.admitIPRate(s.clientIP(r)) {
		writeJSONError(w, http.StatusTooManyRequests, "rate limit exceeded")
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
	s.trackConn(poolConn)

	s.registerPoolSocket(entry, poolConn, ticket)
}

func (s *Server) registerPoolSocket(entry *hostEntry, poolConn net.Conn, ticket string) {
	entry.mu.Lock()
	if entry.closed {
		entry.mu.Unlock()
		s.closeTrackedConn(poolConn)
		return
	}

	// 1. Direct ticket match waiter (deliver under entry.mu so timeout/stop can never race and leak poolConn)
	if ticket != "" {
		if waiter, ok := entry.pendingTickets[ticket]; ok {
			delete(entry.pendingTickets, ticket)
			removeWaiterFromFIFO(&entry.fifoWaiters, waiter)
			delivered := false
			if !waiter.done {
				waiter.done = true
				waiter.ch <- poolConn
				delivered = true
			}
			entry.mu.Unlock()
			if !delivered {
				s.closeTrackedConn(poolConn)
			}
			return
		}
	}

	// 2. FIFO waiter
	for len(entry.fifoWaiters) > 0 {
		waiter := entry.fifoWaiters[0]
		entry.fifoWaiters = entry.fifoWaiters[1:]
		delete(entry.pendingTickets, waiter.ticket)
		if !waiter.done {
			waiter.done = true
			waiter.ch <- poolConn
			entry.mu.Unlock()
			return
		}
	}

	// 3. Push to bounded idle pool (evicting oldest if full) and start idle close/EOF watcher.
	var dropped []*idlePoolSocket
	for len(entry.idlePool) >= s.cfg.MaxWarmPool {
		dropped = append(dropped, entry.idlePool[0])
		entry.idlePool = entry.idlePool[1:]
	}
	now := s.nowFn()
	sock := &idlePoolSocket{
		conn:       poolConn,
		br:         bufio.NewReaderSize(poolConn, 256),
		addedAt:    now,
		lastPingAt: now,
		watchDone:  make(chan struct{}),
	}
	entry.idlePool = append(entry.idlePool, sock)
	s.wg.Add(1)
	entry.mu.Unlock()

	go s.watchIdlePoolSocket(entry, sock)

	for _, d := range dropped {
		d.mu.Lock()
		if !d.activated && !d.dead {
			d.dead = true
			d.activated = true
			_ = writeWSControlFrameLocked(d.conn, ws.StateServerSide, ws.OpClose, []byte{0x03, 0xe8}, 2*time.Second)
		}
		d.mu.Unlock()
		s.closeTrackedConn(d.conn)
	}
}

func removeIdlePoolSocket(entry *hostEntry, target *idlePoolSocket) {
	entry.mu.Lock()
	for i, item := range entry.idlePool {
		if item == target {
			entry.idlePool = append(entry.idlePool[:i], entry.idlePool[i+1:]...)
			break
		}
	}
	entry.mu.Unlock()
}

// watchIdlePoolSocket monitors an idle warm-pool socket for peer Close frames (e.g. "pool shrink",
// "burst ticket expired"), EOF, or read errors so dead sockets are evicted immediately instead of
// being handed to future clients. Yields ownership cleanly when dispatchClientStream claims the socket.
func (s *Server) watchIdlePoolSocket(entry *hostEntry, sock *idlePoolSocket) {
	defer s.wg.Done()
	defer close(sock.watchDone)

	markDeadAndClose := func(sendCloseAck bool, closeCode ws.StatusCode, closeReason string) {
		sock.mu.Lock()
		alreadyDead := sock.dead
		sock.dead = true
		sock.activated = true
		if sendCloseAck && !alreadyDead {
			var payload []byte
			if closeCode != 0 {
				if len(closeReason) > 120 {
					closeReason = closeReason[:120]
				}
				payload = make([]byte, 2+len(closeReason))
				payload[0] = byte(closeCode >> 8)
				payload[1] = byte(closeCode)
				copy(payload[2:], closeReason)
			}
			_ = writeWSControlFrameLocked(sock.conn, ws.StateServerSide, ws.OpClose, payload, 1*time.Second)
		}
		sock.mu.Unlock()
		removeIdlePoolSocket(entry, sock)
		s.closeTrackedConn(sock.conn)
	}

	for {
		sock.mu.Lock()
		claimed := sock.activated
		dead := sock.dead
		sock.mu.Unlock()
		if dead {
			removeIdlePoolSocket(entry, sock)
			return
		}
		if claimed {
			return
		}

		// Peek 1 byte so a SetReadDeadline activation wake never consumes a partial WS header.
		_, err := sock.br.Peek(1)
		if err != nil {
			var netErr net.Error
			if errors.As(err, &netErr) && netErr.Timeout() {
				sock.mu.Lock()
				isClaimed := sock.activated && !sock.dead
				sock.mu.Unlock()
				if isClaimed {
					return
				}
				continue
			}
			markDeadAndClose(false, 0, "")
			return
		}

		hdr, err := ws.ReadHeader(sock.br)
		if err != nil {
			markDeadAndClose(false, 0, "")
			return
		}
		if !hdr.Masked {
			markDeadAndClose(true, ws.StatusProtocolError, "unmasked frame")
			return
		}
		if !hdr.OpCode.IsControl() {
			markDeadAndClose(true, ws.StatusProtocolError, "unexpected data before activate")
			return
		}
		if hdr.Length > MaxControlPayload {
			markDeadAndClose(true, ws.StatusProtocolError, "control payload too large")
			return
		}
		var ctrl []byte
		if hdr.Length > 0 {
			ctrl = make([]byte, hdr.Length)
			if _, err := io.ReadFull(sock.br, ctrl); err != nil {
				markDeadAndClose(false, 0, "")
				return
			}
			ws.Cipher(ctrl, hdr.Mask, 0)
		}

		switch hdr.OpCode {
		case ws.OpPing:
			sock.mu.Lock()
			var writeErr error
			if !sock.dead && !sock.activated {
				writeErr = writeWSControlFrameLocked(sock.conn, ws.StateServerSide, ws.OpPong, ctrl, 2*time.Second)
			}
			sock.mu.Unlock()
			if writeErr != nil {
				markDeadAndClose(false, 0, "")
				return
			}
		case ws.OpPong:
			// Keepalive pong consumed cleanly while idle.
		case ws.OpClose:
			code := ws.StatusNormalClosure
			if len(ctrl) >= 2 {
				code = ws.StatusCode(uint16(ctrl[0])<<8 | uint16(ctrl[1]))
			}
			markDeadAndClose(true, code, "")
			return
		default:
			markDeadAndClose(true, ws.StatusProtocolError, "unsupported control frame")
			return
		}
	}
}

func (s *Server) handleStreamUpgrade(w http.ResponseWriter, r *http.Request) {
	if rawSub := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Protocol")); rawSub != "" {
		if !offersSubprotocol(rawSub, RelayWSSubprotocol) {
			writeJSONError(w, http.StatusBadRequest, "unsupported subprotocol")
			return
		}
	}

	q := r.URL.Query()
	targetFp := strings.ToLower(strings.TrimSpace(q.Get("target")))
	rt := strings.TrimSpace(q.Get("rt"))

	var rateIP string
	if strings.TrimSpace(r.Header.Get("X-Kiki-Relay-Hop")) != "" {
		if !hex64Re.MatchString(targetFp) {
			_ = s.admitIPRate(s.clientIP(r))
			writeJSONError(w, http.StatusBadRequest, "invalid target fingerprint")
			return
		}
		_, forwardedIP, hopStatus, hopErr := s.verifyIncomingTransitHop(r, targetFp, rt)
		if hopErr != nil {
			_ = s.admitIPRate(s.clientIP(r))
			writeJSONError(w, hopStatus, hopErr.Error())
			return
		}
		// Verified 1-leg transit peer: rate-limit and count streams per authenticated end-client IP,
		// never collapsing distinct transit users into the ingress peer's single IP bucket.
		rateIP = forwardedIP
		if !s.admitIP(rateIP) {
			writeJSONError(w, http.StatusTooManyRequests, "rate limit exceeded")
			return
		}
	} else {
		rateIP = s.clientIP(r)
		if !s.admitIP(rateIP) {
			writeJSONError(w, http.StatusTooManyRequests, "rate limit exceeded")
			return
		}
		if !hex64Re.MatchString(targetFp) {
			writeJSONError(w, http.StatusBadRequest, "invalid target fingerprint")
			return
		}
	}

	var minGrantEpoch uint64
	var revokedGrantIDs map[string]struct{}
	s.mu.Lock()
	entry, ok := s.hosts[targetFp]
	s.mu.Unlock()
	if ok {
		entry.mu.Lock()
		minGrantEpoch = entry.minGrantEpoch
		if len(entry.revokedGrantIDs) > 0 {
			revokedGrantIDs = make(map[string]struct{}, len(entry.revokedGrantIDs))
			for id := range entry.revokedGrantIDs {
				revokedGrantIDs[id] = struct{}{}
			}
		}
		entry.mu.Unlock()
	}

	if s.cfg.RequireTicket {
		capKey := DeriveCapKey(s.serverSecret, targetFp)
		if !VerifyStreamTicketWithPolicy(capKey, targetFp, rt, s.nowFn().Unix(), minGrantEpoch, revokedGrantIDs) {
			if s.cfg.VerifyURL == "" || rt == "" || !s.verifyViaWebhook(r.Context(), targetFp, rt) {
				writeJSONError(w, http.StatusForbidden, "invalid or missing relay ticket")
				return
			}
		}
	}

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

	if !s.acquireGlobalAndIPStream(rateIP) {
		entry.mu.Lock()
		entry.activeStreams--
		entry.mu.Unlock()
		writeJSONError(w, http.StatusServiceUnavailable, "stream capacity reached")
		return
	}

	releaseAll := func() {
		s.releaseGlobalAndIPStream(rateIP)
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

func (s *Server) closeTrackedConn(c net.Conn) {
	s.untrackConn(c)
	_ = c.Close()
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
		if candidate.activated || candidate.dead {
			candidate.mu.Unlock()
			continue
		}
		candidate.activated = true
		candidate.mu.Unlock()

		// Stop the idle watcher cleanly and acquire exclusive read ownership of candidate.conn.
		_ = candidate.conn.SetReadDeadline(time.Unix(1, 0))
		<-candidate.watchDone

		candidate.mu.Lock()
		isDead := candidate.dead
		candidate.mu.Unlock()
		if isDead {
			s.closeTrackedConn(candidate.conn)
			continue
		}
		_ = candidate.conn.SetReadDeadline(time.Time{})

		candidate.mu.Lock()
		err := writeWSTextFrameLocked(candidate.conn, ws.StateServerSide, activateMsg, 3*time.Second)
		candidate.mu.Unlock()
		if err != nil {
			s.closeTrackedConn(candidate.conn)
			continue
		}

		// Notify host to replenish 1 warm pool socket (v1 compatible)
		_ = entry.sendControlJSON(map[string]any{"type": "replenish", "need": 1})
		pumpConn := wrapBufferedConn(candidate.conn, candidate.br)
		defer s.untrackConn(candidate.conn)
		PumpWebSockets(clientConn, ws.StateServerSide, pumpConn, ws.StateServerSide)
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

	cancelWaiter := func() {
		entry.mu.Lock()
		delete(entry.pendingTickets, openTicket)
		removeWaiterFromFIFO(&entry.fifoWaiters, waiter)
		alreadyDelivered := waiter.done
		waiter.done = true
		entry.mu.Unlock()
		if alreadyDelivered {
			if extra, ok := <-waiter.ch; ok && extra != nil {
				s.closeTrackedConn(extra)
			}
		}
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
		cancelWaiter()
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
			s.closeTrackedConn(poolConn)
			var mu sync.Mutex
			writeWSClose(clientConn, &mu, ws.StateServerSide, ws.StatusInternalServerError, "pool activate failed")
			_ = clientConn.Close()
			return
		}
		defer s.untrackConn(poolConn)
		PumpWebSockets(clientConn, ws.StateServerSide, poolConn, ws.StateServerSide)

	case <-timer.C:
		cancelWaiter()
		var mu sync.Mutex
		writeWSClose(clientConn, &mu, ws.StateServerSide, wsStatusTryAgainLater, "relay pool timeout")
		_ = clientConn.Close()

	case <-s.stopCh:
		cancelWaiter()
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
