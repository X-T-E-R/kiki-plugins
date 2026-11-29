package relay

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gobwas/ws"
)

const TransitDialTimeout = 3 * time.Second

type TransitPeer struct {
	NodeID string
	WSSURL string
	Secret string
}

type TransitIngressHint struct {
	NodeID string `json:"nodeId"`
	URL    string `json:"url"`
	IAT    string `json:"iat,omitempty"`
}

const transitIATTTLSec = 3600

func (s *Server) buildTransitIngressForHost(fp string) []TransitIngressHint {
	if len(s.transitPeerIDs) == 0 {
		return nil
	}
	expSec := s.nowFn().Unix() + transitIATTTLSec
	hints := make([]TransitIngressHint, 0, len(s.transitPeerIDs))
	for _, peerID := range s.transitPeerIDs {
		peer := s.transitPeers[peerID]
		hints = append(hints, TransitIngressHint{
			NodeID: peer.NodeID,
			URL:    peer.WSSURL,
			IAT:    MintIngressAdmissionToken(peer.Secret, s.cfg.NodeID, fp, expSec),
		})
	}
	return hints
}

// ParseTransitPeerSpec parses `<nodeId>=<wssUrl>#<sharedPeerSecret>`.
func ParseTransitPeerSpec(spec string) (TransitPeer, error) {
	trimmed := strings.TrimSpace(spec)
	eqIdx := strings.IndexByte(trimmed, '=')
	if eqIdx <= 0 {
		return TransitPeer{}, fmt.Errorf("invalid transit peer spec (expected nodeId=wssUrl#secret)")
	}
	nodeID := strings.TrimSpace(trimmed[:eqIdx])
	if !nodeIDRe.MatchString(nodeID) {
		return TransitPeer{}, fmt.Errorf("invalid transit peer nodeId %q", nodeID)
	}
	rest := trimmed[eqIdx+1:]
	hashIdx := strings.LastIndexByte(rest, '#')
	if hashIdx <= 0 || hashIdx == len(rest)-1 {
		return TransitPeer{}, fmt.Errorf("transit peer %q missing #sharedPeerSecret", nodeID)
	}
	rawURL := strings.TrimSpace(rest[:hashIdx])
	secret := strings.TrimSpace(rest[hashIdx+1:])
	if secret == "" {
		return TransitPeer{}, fmt.Errorf("transit peer %q has empty secret", nodeID)
	}
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" {
		return TransitPeer{}, fmt.Errorf("transit peer %q has invalid url", nodeID)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme == "https" {
		scheme = "wss"
	} else if scheme == "http" {
		scheme = "ws"
	}
	if scheme != "wss" && scheme != "ws" {
		return TransitPeer{}, fmt.Errorf("transit peer %q url must use wss:// or ws://", nodeID)
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return TransitPeer{}, fmt.Errorf("transit peer %q url must not contain userinfo, query, or fragment", nodeID)
	}
	pathname := strings.TrimRight(u.Path, "/")
	if pathname == "/" {
		pathname = ""
	}
	normalized := scheme + "://" + strings.ToLower(u.Host) + pathname
	return TransitPeer{
		NodeID: nodeID,
		WSSURL: normalized,
		Secret: secret,
	}, nil
}

func (s *Server) handleTransitUpgrade(w http.ResponseWriter, r *http.Request) {
	// Strict max 1 hop: reject any already-hopped transit request.
	if rawHop := strings.TrimSpace(r.Header.Get("X-Kiki-Relay-Hop")); rawHop != "" {
		hop, err := strconv.Atoi(rawHop)
		if err != nil || hop >= 1 {
			writeJSONError(w, http.StatusBadRequest, "max_transit_hops_exceeded")
			return
		}
	}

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
	homeID := strings.TrimSpace(q.Get("home"))
	peer, ok := s.transitPeers[homeID]
	if !ok {
		writeJSONError(w, http.StatusForbidden, "unknown transit peer")
		return
	}
	rt := strings.TrimSpace(q.Get("rt"))
	if rt == "" && s.cfg.RequireTicket {
		writeJSONError(w, http.StatusForbidden, "missing home relay ticket")
		return
	}

	nowSec := s.nowFn().Unix()
	if !s.cfg.TransitOpenIngress {
		iat := strings.TrimSpace(q.Get("iat"))
		if !VerifyIngressAdmissionToken(peer.Secret, peer.NodeID, targetFp, iat, nowSec) {
			writeJSONError(w, http.StatusForbidden, "invalid ingress admission token")
			return
		}
	}

	if !s.acquireGlobalAndIPStream(clientIP) {
		writeJSONError(w, http.StatusServiceUnavailable, "stream capacity reached")
		return
	}
	released := false
	release := func() {
		if !released {
			released = true
			s.releaseGlobalAndIPStream(clientIP)
		}
	}

	// Dial configured Home Relay over BBR-enabled TCP/TLS socket before upgrading client.
	upstreamURL := fmt.Sprintf("%s/v1/stream?target=%s&rt=%s",
		peer.WSSURL,
		url.QueryEscape(targetFp),
		url.QueryEscape(rt),
	)
	upstreamHeaders := http.Header{}
	upstreamHeaders.Set("X-Kiki-Relay-Hop", "1")
	upstreamHeaders.Set("X-Kiki-Relay-From", s.cfg.NodeID)
	upstreamHeaders.Set("X-Kiki-Relay-Peer-Auth", MintPeerAuthHeader(peer.Secret, s.cfg.NodeID, targetFp, nowSec))

	var upstreamStatus int
	dialer := ws.Dialer{
		Timeout:   TransitDialTimeout,
		Protocols: []string{RelayWSSubprotocol},
		Header:    ws.HandshakeHeaderHTTP(upstreamHeaders),
		NetDial: func(ctx context.Context, network, addr string) (net.Conn, error) {
			nd := &net.Dialer{
				Timeout:   TransitDialTimeout,
				KeepAlive: 30 * time.Second,
				Control:   SocketControl,
			}
			return nd.DialContext(ctx, network, addr)
		},
		TLSConfig: s.cfg.TransitTLSConfig,
		OnStatusError: func(status int, _ []byte, _ io.Reader) {
			upstreamStatus = status
		},
	}

	ctx, cancel := context.WithTimeout(r.Context(), TransitDialTimeout)
	upstreamConn, upstreamBR, _, err := dialer.Dial(ctx, upstreamURL)
	cancel()
	if err != nil {
		release()
		if upstreamStatus == http.StatusForbidden || upstreamStatus == http.StatusUnauthorized {
			writeJSONError(w, upstreamStatus, "home relay rejected ticket or peer auth")
			return
		}
		if upstreamStatus == http.StatusBadRequest {
			writeJSONError(w, http.StatusBadRequest, "home relay rejected transit request")
			return
		}
		writeJSONError(w, http.StatusBadGateway, "home relay transit dial failed")
		return
	}
	upstreamWrapped := wrapBufferedConn(upstreamConn, upstreamBR)

	upgrader := ws.HTTPUpgrader{
		Protocol: func(proto string) bool {
			return proto == RelayWSSubprotocol
		},
	}
	clientConn, clientRW, _, err := upgrader.Upgrade(r, w)
	if err != nil {
		_ = upstreamWrapped.Close()
		release()
		return
	}
	var clientBR *bufioReaderWrap
	if clientRW != nil {
		clientBR = &bufioReaderWrap{r: clientRW.Reader}
	}
	var clientWrapped net.Conn = clientConn
	if clientBR != nil {
		clientWrapped = wrapBufferedConn(clientConn, clientBR.r)
	}

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer release()
		s.trackConn(clientWrapped)
		s.trackConn(upstreamWrapped)
		defer s.untrackConn(clientWrapped)
		defer s.untrackConn(upstreamWrapped)
		PumpWebSockets(clientWrapped, ws.StateServerSide, upstreamWrapped, ws.StateClientSide)
	}()
}

// verifyIncomingTransitHop enforces hop <= 1 and peer auth on /v1/stream when X-Kiki-Relay-Hop is sent.
func (s *Server) verifyIncomingTransitHop(r *http.Request, targetFp string) (int, error) {
	rawHop := strings.TrimSpace(r.Header.Get("X-Kiki-Relay-Hop"))
	if rawHop == "" {
		return 0, nil
	}
	hop, err := strconv.Atoi(rawHop)
	if err != nil || hop < 1 || hop > 1 {
		return http.StatusBadRequest, errors.New("max_transit_hops_exceeded")
	}
	fromID := strings.TrimSpace(r.Header.Get("X-Kiki-Relay-From"))
	peerAuth := strings.TrimSpace(r.Header.Get("X-Kiki-Relay-Peer-Auth"))
	peer, ok := s.transitPeers[fromID]
	if !ok {
		return http.StatusForbidden, errors.New("untrusted transit ingress peer")
	}
	if !VerifyPeerAuthHeader(peer.Secret, fromID, targetFp, peerAuth, s.nowFn().Unix()) {
		return http.StatusForbidden, errors.New("invalid transit peer auth")
	}
	return 0, nil
}

// Unused helper guard for explicit TLS config in tests.
var _ = (*tls.Config)(nil)
