package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/X-T-E-R/kiki-plugins/plugins/official/kiki-relay/go-relay/internal/relay"
)

type multiFlag []string

func (m *multiFlag) String() string { return strings.Join(*m, ",") }
func (m *multiFlag) Set(v string) error {
	for _, part := range strings.Split(v, ",") {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			*m = append(*m, trimmed)
		}
	}
	return nil
}

func envOr(keys ...string) string {
	for _, k := range keys {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			return v
		}
	}
	return ""
}

func envIntOr(defaultVal int, keys ...string) int {
	for _, k := range keys {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			if n, err := strconv.Atoi(v); err == nil {
				return n
			}
		}
	}
	return defaultVal
}

func envBoolOr(defaultVal bool, keys ...string) bool {
	for _, k := range keys {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			lower := strings.ToLower(v)
			return lower == "1" || lower == "true" || lower == "yes"
		}
	}
	return defaultVal
}

func runHealthcheck(port int, basePath string) int {
	bp := relay.NormalizeBasePath(basePath)
	url := fmt.Sprintf("http://127.0.0.1:%d%s/v1/health", port, bp)
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get(url)
	if err != nil {
		return 1
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 1
	}
	var out struct {
		OK bool `json:"ok"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil || !out.OK {
		return 1
	}
	return 0
}

func main() {
	defaultHost := envOr("RELAY_HOST")
	if defaultHost == "" {
		defaultHost = "0.0.0.0"
	}
	// Support Railway / PaaS $PORT automatically when RELAY_PORT is unset.
	defaultPort := envIntOr(9440, "RELAY_PORT", "PORT")
	defaultStateDir := envOr("RELAY_STATE_DIR")
	if defaultStateDir == "" {
		defaultStateDir = "/var/lib/kiki-relay"
	}
	defaultNodeID := envOr("RELAY_NODE_ID")
	if defaultNodeID == "" {
		defaultNodeID = "relay-1"
	}
	defaultStunPort := envIntOr(3478, "RELAY_STUN_PORT")

	var (
		host               = flag.String("host", defaultHost, "Bind address (RELAY_HOST)")
		port               = flag.Int("port", defaultPort, "Listen TCP port (RELAY_PORT or $PORT)")
		basePath           = flag.String("base-path", envOr("RELAY_BASE_PATH"), "URL prefix e.g. /kiki-relay (RELAY_BASE_PATH)")
		publicURL          = flag.String("public-url", envOr("RELAY_PUBLIC_URL"), "External WSS URL (RELAY_PUBLIC_URL)")
		label              = flag.String("name", envOr("RELAY_NAME"), "Display name for share URI (RELAY_NAME)")
		nodeID             = flag.String("node-id", defaultNodeID, "Node identifier advertised in /v1/probe (RELAY_NODE_ID)")
		region             = flag.String("region", envOr("RELAY_REGION"), "Region tag e.g. SG, TYO, EU (RELAY_REGION)")
		token              = flag.String("token", envOr("RELAY_HOST_TOKEN"), "Host registration Bearer token (RELAY_HOST_TOKEN)")
		secret             = flag.String("secret", envOr("RELAY_SERVER_SECRET", "RELAY_SECRET"), "HMAC root secret (RELAY_SERVER_SECRET / RELAY_SECRET)")
		stateDir           = flag.String("state-dir", defaultStateDir, "Persistent state directory for secret file (RELAY_STATE_DIR)")
		verifyURL          = flag.String("verify-url", envOr("RELAY_VERIFY_URL"), "Optional ticket verification webhook (RELAY_VERIFY_URL)")
		trustProxy         = flag.Bool("trust-proxy", envBoolOr(false, "RELAY_TRUST_PROXY"), "Trust X-Forwarded-For / X-Forwarded-Host")
		trustedProxyHops   = flag.Int("trusted-proxy-hops", envIntOr(1, "RELAY_TRUSTED_PROXY_HOPS"), "Number of trusted reverse proxy hops for X-Forwarded-For (RELAY_TRUSTED_PROXY_HOPS)")
		noTicket           = flag.Bool("no-ticket", envBoolOr(false, "RELAY_NO_TICKET"), "Allow unticketed /v1/stream (testing only)")
		tlsCert            = flag.String("tls-cert", envOr("RELAY_TLS_CERT"), "TLS certificate PEM file for direct :443 mode")
		tlsKey             = flag.String("tls-key", envOr("RELAY_TLS_KEY"), "TLS private key PEM file for direct :443 mode")
		stunHost           = flag.String("stun-host", envOr("RELAY_STUN_HOST"), "UDP STUN bind address; empty binds all interfaces (RELAY_STUN_HOST)")
		stunPort           = flag.Int("stun-port", defaultStunPort, "UDP STUN Binding port; 0 disables (RELAY_STUN_PORT)")
		transitOpenIngress = flag.Bool("transit-open-ingress", envBoolOr(false, "RELAY_TRANSIT_OPEN_INGRESS"), "Allow /v1/transit without iat (rate-limited; home still verifies rt)")
		healthcheck        = flag.Bool("healthcheck", false, "Run local HTTP /v1/health check and exit")
	)
	var transitPeerSpecs multiFlag
	if envPeers := envOr("RELAY_TRANSIT_PEERS"); envPeers != "" {
		_ = transitPeerSpecs.Set(envPeers)
	}
	flag.Var(&transitPeerSpecs, "transit-peer", "Static 1-leg transit peer <nodeId>=<wssUrl>#<sharedSecret> (repeatable)")
	var allowedOrigins multiFlag
	if envAllowed := envOr("RELAY_ALLOWED_ORIGINS"); envAllowed != "" {
		_ = allowedOrigins.Set(envAllowed)
	}
	flag.Var(&allowedOrigins, "allowed-origin", "Explicit allowed host-challenge origin path when serving multiple aliases (repeatable, RELAY_ALLOWED_ORIGINS)")
	flag.Parse()

	if *healthcheck {
		os.Exit(runHealthcheck(*port, *basePath))
	}

	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))

	peers := make([]relay.TransitPeer, 0, len(transitPeerSpecs))
	for _, spec := range transitPeerSpecs {
		p, err := relay.ParseTransitPeerSpec(spec)
		if err != nil {
			logger.Error("invalid transit peer", "err", err)
			os.Exit(2)
		}
		peers = append(peers, p)
	}

	requireTicket := !*noTicket
	if reqRaw := envOr("RELAY_REQUIRE_TICKET"); reqRaw != "" && !*noTicket {
		lower := strings.ToLower(reqRaw)
		requireTicket = lower != "0" && lower != "false"
	}

	srv, err := relay.StartServer(relay.Config{
		Host:               *host,
		Port:               *port,
		BasePath:           *basePath,
		PublicURL:          *publicURL,
		AllowedOrigins:     allowedOrigins,
		Label:              *label,
		NodeID:             *nodeID,
		Region:             *region,
		HostToken:          *token,
		Secret:             *secret,
		StateDir:           *stateDir,
		VerifyURL:          *verifyURL,
		TrustProxy:         *trustProxy,
		TrustedProxyHops:   *trustedProxyHops,
		RequireTicket:      requireTicket,
		TLSCertFile:        *tlsCert,
		TLSKeyFile:         *tlsKey,
		STUNHost:           *stunHost,
		STUNPort:           *stunPort,
		TransitPeers:       peers,
		TransitOpenIngress: *transitOpenIngress,
		Logger:             logger,
	})
	if err != nil {
		logger.Error("failed to start kiki-relay", "err", err)
		os.Exit(1)
	}

	scheme := "http"
	if *tlsCert != "" {
		scheme = "https"
	}
	pathDisplay := srv.BasePath()
	if pathDisplay == "" {
		pathDisplay = "/"
	}
	fmt.Printf("[kiki-relay] v2 (go) listening on %s://%s:%d%s (node=%s region=%s bbr=%s stun=%d transitPeers=%d)\n",
		scheme, *host, srv.Port(), pathDisplay, *nodeID, *region, srv.BBRState(), srv.STUNPort(), len(peers))
	if uri := srv.ShareURI(); uri != "" {
		fmt.Printf("[kiki-relay] share link:\n  %s\n", uri)
	}

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Stop(ctx)
}
