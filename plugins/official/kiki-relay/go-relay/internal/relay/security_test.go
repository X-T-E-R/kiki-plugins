package relay

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"sync"
	"testing"
	"time"

	"github.com/gobwas/ws"
	"github.com/gobwas/ws/wsutil"
)

func registerHostWithHeadersAndOrigin(t *testing.T, baseWS, token string, id *testHostIdentity, signOrigin string, extraHeaders http.Header, minGrantEpoch uint64) (net.Conn, map[string]any, error) {
	t.Helper()
	conn, status, err := dialWS(t, baseWS+"/v1/host", token, []string{RelayWSSubprotocol}, extraHeaders)
	if err != nil {
		return nil, nil, fmt.Errorf("dial status=%d: %w", status, err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	raw, op, err := wsutil.ReadServerData(conn)
	if err != nil || op != ws.OpText {
		_ = conn.Close()
		return nil, nil, fmt.Errorf("read challenge op=%v: %w", op, err)
	}
	var ch struct {
		Type  string `json:"type"`
		Nonce string `json:"nonce"`
		Ts    int64  `json:"ts"`
	}
	if err := json.Unmarshal(raw, &ch); err != nil || ch.Type != "challenge" {
		_ = conn.Close()
		return nil, nil, fmt.Errorf("bad challenge %s", string(raw))
	}
	preimage := fmt.Sprintf("kiki-relay-host-v1:%s:%s:%s:%d", signOrigin, id.fp, ch.Nonce, ch.Ts)
	digest := sha256.Sum256([]byte(preimage))
	sig, err := ecdsa.SignASN1(rand.Reader, id.priv, digest[:])
	if err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	payloadMap := map[string]any{
		"type":      "register",
		"spkiDer":   base64.StdEncoding.EncodeToString(id.spkiDer),
		"signature": base64.StdEncoding.EncodeToString(sig),
	}
	if minGrantEpoch > 0 {
		payloadMap["minGrantEpoch"] = minGrantEpoch
	}
	regPayload, _ := json.Marshal(payloadMap)
	if err := wsutil.WriteClientText(conn, regPayload); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	rawReg, op, err := wsutil.ReadServerData(conn)
	if err != nil || op != ws.OpText {
		_ = conn.Close()
		return nil, nil, fmt.Errorf("register rejected op=%v: %w", op, err)
	}
	var reg map[string]any
	if err := json.Unmarshal(rawReg, &reg); err != nil || reg["type"] != "registered" {
		_ = conn.Close()
		return nil, nil, fmt.Errorf("unexpected register reply %s", string(rawReg))
	}
	_ = conn.SetReadDeadline(time.Time{})
	return conn, reg, nil
}

func TestH1_OriginBindingIgnoresForgedHostHeaderWhenPublicURLSet(t *testing.T) {
	srv, err := StartServer(Config{
		Host:           "127.0.0.1",
		Port:           0,
		PublicURL:      "wss://relay.honest.example/kiki-relay",
		AllowedOrigins: []string{"relay-alias.honest.example/kiki-relay"},
		TrustProxy:     true,
		RequireTicket:  true,
		STUNPort:       0,
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	defer srv.Stop(context.Background())

	baseWS := fmt.Sprintf("ws://127.0.0.1:%d/kiki-relay", srv.Port())
	hostID := newTestHostIdentity(t)

	// 1. Relayed signature bound to evil.example:7000 with matching forged Host & X-Forwarded-Host MUST be rejected.
	forgedHdr := http.Header{}
	forgedHdr.Set("Host", "evil.example:7000")
	forgedHdr.Set("X-Forwarded-Host", "evil.example:7000")
	if conn, _, err := registerHostWithHeadersAndOrigin(t, baseWS, "", hostID, "evil.example:7000/kiki-relay", forgedHdr, 0); err == nil {
		_ = conn.Close()
		t.Fatalf("expected forged Host/XFH origin signature to be rejected when PublicURL is set")
	}
	if got := srv.Stats().RegisteredHosts; got != 0 {
		t.Fatalf("expected 0 registered hosts after forged attempt, got %d", got)
	}

	// 2. Signature bound to configured PublicURL origin succeeds even when Host header is 127.0.0.1.
	conn, reg, err := registerHostWithHeadersAndOrigin(t, baseWS, "", hostID, "relay.honest.example/kiki-relay", nil, 0)
	if err != nil {
		t.Fatalf("expected configured PublicURL origin to succeed: %v", err)
	}
	defer conn.Close()
	if reg["fp"] != hostID.fp {
		t.Fatalf("unexpected registered fp: %+v", reg)
	}

	// 3. Explicit AllowedOrigins alias also succeeds.
	hostID2 := newTestHostIdentity(t)
	conn2, _, err := registerHostWithHeadersAndOrigin(t, baseWS, "", hostID2, "relay-alias.honest.example/kiki-relay", nil, 0)
	if err != nil {
		t.Fatalf("expected explicit AllowedOrigins alias to succeed: %v", err)
	}
	defer conn2.Close()
}

func TestH2_HostAdmissionCapsAndPreRegisterSemaphore(t *testing.T) {
	srv, err := StartServer(Config{
		Host:                "127.0.0.1",
		Port:                0,
		MaxHosts:            3,
		MaxHostsPerIP:       2,
		MaxPreRegisterConns: 2,
		RateLimitPerMin:     100,
		RegisterTimeout:     2 * time.Second,
		RequireTicket:       true,
		STUNPort:            0,
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	defer srv.Stop(context.Background())

	baseWS := fmt.Sprintf("ws://127.0.0.1:%d", srv.Port())

	// 1. Pre-register semaphore caps concurrent unauthenticated control sockets at 2.
	pre1, st1, err1 := dialWS(t, baseWS+"/v1/host", "", []string{RelayWSSubprotocol}, nil)
	if err1 != nil || st1 != http.StatusSwitchingProtocols {
		t.Fatalf("pre1 dial failed: status=%d err=%v", st1, err1)
	}
	pre2, st2, err2 := dialWS(t, baseWS+"/v1/host", "", []string{RelayWSSubprotocol}, nil)
	if err2 != nil || st2 != http.StatusSwitchingProtocols {
		t.Fatalf("pre2 dial failed: status=%d err=%v", st2, err2)
	}
	_, st3, err3 := dialWS(t, baseWS+"/v1/host", "", []string{RelayWSSubprotocol}, nil)
	if err3 == nil || st3 != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when pre-register semaphore full, got status=%d err=%v", st3, err3)
	}
	_ = pre1.Close()
	_ = pre2.Close()
	time.Sleep(50 * time.Millisecond)

	// 2. MaxHostsPerIP=2 allows 2 distinct hosts from 127.0.0.1, rejects 3rd distinct host,
	//    and still allows superseding an existing fp!
	h1 := newTestHostIdentity(t)
	h2 := newTestHostIdentity(t)
	h3 := newTestHostIdentity(t)

	c1, _, _ := registerTestHost(t, baseWS, "", h1)
	defer c1.Close()
	c2, _, _ := registerTestHost(t, baseWS, "", h2)
	defer c2.Close()

	origin, _ := CanonicalOriginPath(baseWS)
	if c3, _, err := registerHostWithHeadersAndOrigin(t, baseWS, "", h3, origin, nil, 0); err == nil {
		_ = c3.Close()
		t.Fatalf("expected 3rd distinct host from same IP to be rejected by MaxHostsPerIP=2")
	}
	if got := srv.Stats().RegisteredHosts; got != 2 {
		t.Fatalf("expected 2 registered hosts, got %d", got)
	}

	// Superseding h1 from the same IP must still succeed even at MaxHostsPerIP.
	c1New, _, err := registerHostWithHeadersAndOrigin(t, baseWS, "", h1, origin, nil, 0)
	if err != nil {
		t.Fatalf("expected supersede of existing host to succeed at cap: %v", err)
	}
	defer c1New.Close()
	if got := srv.Stats().RegisteredHosts; got != 2 {
		t.Fatalf("expected 2 registered hosts after supersede, got %d", got)
	}

	// 3. /v1/host and /v1/pool enforce IP rate limiting (429).
	rateSrv, err := StartServer(Config{
		Host:            "127.0.0.1",
		Port:            0,
		RateLimitPerMin: 2,
		RequireTicket:   true,
		STUNPort:        0,
	})
	if err != nil {
		t.Fatalf("StartServer rateSrv: %v", err)
	}
	defer rateSrv.Stop(context.Background())
	rateWS := fmt.Sprintf("ws://127.0.0.1:%d", rateSrv.Port())

	// Use 2 rate tokens on /v1/pool (invalid params still after rate check) -> 3rd returns 429.
	for i := 0; i < 2; i++ {
		_, st, _ := dialWS(t, rateWS+"/v1/pool?fp=bad", "", []string{RelayWSSubprotocol}, nil)
		if st != http.StatusBadRequest {
			t.Fatalf("expected 400 on req %d, got %d", i, st)
		}
	}
	_, st429, err429 := dialWS(t, rateWS+"/v1/host", "", []string{RelayWSSubprotocol}, nil)
	if err429 == nil || st429 != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on /v1/host after rate limit exhausted, got status=%d err=%v", st429, err429)
	}
}

func TestL4_StopClosesPreRegisterAndIdlePoolSocketsPromptly(t *testing.T) {
	srv, err := StartServer(Config{
		Host:            "127.0.0.1",
		Port:            0,
		RegisterTimeout: 10 * time.Second,
		RequireTicket:   true,
		STUNPort:        0,
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	baseWS := fmt.Sprintf("ws://127.0.0.1:%d", srv.Port())

	// Register one host with an idle pool socket.
	h := newTestHostIdentity(t)
	ctrl, capKey, _ := registerTestHost(t, baseWS, "", h)
	defer ctrl.Close()
	pool, _, _, err := openTestPool(t, baseWS, "", capKey, h.fp, "")
	if err != nil {
		t.Fatalf("openTestPool: %v", err)
	}
	defer pool.Close()

	// Open a pre-register socket and deliberately never send a register frame.
	preConn, _, err := dialWS(t, baseWS+"/v1/host", "", []string{RelayWSSubprotocol}, nil)
	if err != nil {
		t.Fatalf("dial pre-register: %v", err)
	}
	defer preConn.Close()
	_, _, _ = wsutil.ReadServerData(preConn) // consume challenge

	start := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := srv.Stop(ctx); err != nil {
		t.Fatalf("Stop returned error: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 1*time.Second {
		t.Fatalf("Stop stalled on pre-register/idle sockets: elapsed=%v", elapsed)
	}
}

func TestM1_TransitDistinctUsersGetDistinctBucketsAtHome(t *testing.T) {
	sharedPeerSecret := "transit-m1-secret"

	homeSrv, err := StartServer(Config{
		Host:            "127.0.0.1",
		Port:            0,
		NodeID:          "home-1",
		Secret:          "home-secret",
		MaxStreamsPerIP: 2,
		RequireTicket:   true,
		STUNPort:        0,
		TransitPeers: []TransitPeer{
			{NodeID: "ingress-1", WSSURL: "ws://127.0.0.1:1", Secret: sharedPeerSecret},
		},
	})
	if err != nil {
		t.Fatalf("start home: %v", err)
	}
	defer homeSrv.Stop(context.Background())
	homeWS := fmt.Sprintf("ws://127.0.0.1:%d", homeSrv.Port())

	ingressSrv, err := StartServer(Config{
		Host:            "127.0.0.1",
		Port:            0,
		NodeID:          "ingress-1",
		Secret:          "ingress-secret",
		TrustProxy:      true,
		MaxStreamsPerIP: 10,
		RequireTicket:   true,
		STUNPort:        0,
		TransitPeers: []TransitPeer{
			{NodeID: "home-1", WSSURL: homeWS, Secret: sharedPeerSecret},
		},
	})
	if err != nil {
		t.Fatalf("start ingress: %v", err)
	}
	defer ingressSrv.Stop(context.Background())
	ingressWS := fmt.Sprintf("ws://127.0.0.1:%d", ingressSrv.Port())

	hostID := newTestHostIdentity(t)
	ctrlConn, homeCapKey, homeReg := registerTestHost(t, homeWS, "", hostID)
	defer ctrlConn.Close()

	rawIngress := homeReg["transitIngress"].([]any)
	validIAT := rawIngress[0].(map[string]any)["iat"].(string)
	grantTicket := mintTestGrantTicket(homeCapKey, hostID.fp, "grant_m1")

	// Open 6 warm pool sockets on home so streams stay open simultaneously.
	var pools []net.Conn
	for i := 0; i < 6; i++ {
		pc, _, _, err := openTestPool(t, homeWS, "", homeCapKey, hostID.fp, "")
		if err != nil {
			t.Fatalf("open pool %d: %v", i, err)
		}
		pools = append(pools, pc)
		go func(c net.Conn) {
			defer c.Close()
			_, _, _ = wsutil.ReadServerData(c) // activate
			for {
				d, op, err := wsutil.ReadServerData(c)
				if err != nil {
					return
				}
				if op == ws.OpBinary {
					_ = wsutil.WriteClientBinary(c, d)
				}
			}
		}(pc)
	}
	defer func() {
		for _, p := range pools {
			_ = p.Close()
		}
	}()

	qValid := url.Values{"target": {hostID.fp}, "home": {"home-1"}, "iat": {validIAT}, "rt": {grantTicket}}

	// 4 distinct end-user IPs through the SAME ingress relay must ALL succeed even though home MaxStreamsPerIP=2.
	var openClients []net.Conn
	for i := 1; i <= 4; i++ {
		hdr := http.Header{}
		hdr.Set("X-Forwarded-For", fmt.Sprintf("198.51.100.%d", i))
		c, status, err := dialWS(t, ingressWS+"/v1/transit?"+qValid.Encode(), "", []string{RelayWSSubprotocol}, hdr)
		if err != nil || status != http.StatusSwitchingProtocols {
			t.Fatalf("distinct transit user #%d failed: status=%d err=%v", i, status, err)
		}
		openClients = append(openClients, c)
	}
	defer func() {
		for _, c := range openClients {
			_ = c.Close()
		}
	}()

	// Meanwhile, user #1 opening a 2nd stream succeeds, and a 3rd concurrent stream from user #1 hits home MaxStreamsPerIP=2!
	u1Hdr := http.Header{}
	u1Hdr.Set("X-Forwarded-For", "198.51.100.1")
	c1b, st1b, err1b := dialWS(t, ingressWS+"/v1/transit?"+qValid.Encode(), "", []string{RelayWSSubprotocol}, u1Hdr)
	if err1b != nil || st1b != http.StatusSwitchingProtocols {
		t.Fatalf("user #1 2nd stream failed: status=%d err=%v", st1b, err1b)
	}
	defer c1b.Close()

	_, st1c, err1c := dialWS(t, ingressWS+"/v1/transit?"+qValid.Encode(), "", []string{RelayWSSubprotocol}, u1Hdr)
	if err1c == nil || (st1c != http.StatusTooManyRequests && st1c != http.StatusServiceUnavailable) {
		t.Fatalf("expected user #1 3rd concurrent stream to be rejected by home MaxStreamsPerIP=2, got status=%d err=%v", st1c, err1c)
	}
}

func TestL2_L3_TransitHopNegativeAndPeerAuthReplayAndCleartextRejection(t *testing.T) {
	// L3: ParseTransitPeerSpec rejects cleartext ws:// on public hosts, allows wss:// and ws://127.0.0.1.
	if _, err := ParseTransitPeerSpec("sg-1=ws://relay.public.example/kiki-relay#secret123"); err == nil {
		t.Fatalf("expected ws:// public transit peer to be rejected")
	}
	if _, err := ParseTransitPeerSpec("sg-1=wss://relay.public.example/kiki-relay#secret123"); err != nil {
		t.Fatalf("expected wss:// public transit peer to be accepted: %v", err)
	}
	if _, err := ParseTransitPeerSpec("sg-1=ws://127.0.0.1:9440#secret123"); err != nil {
		t.Fatalf("expected ws://127.0.0.1 loopback transit peer to be accepted: %v", err)
	}

	sharedSecret := "peer-l3-secret"
	srv, err := StartServer(Config{
		Host:          "127.0.0.1",
		Port:          0,
		NodeID:        "home-1",
		Secret:        "home-secret",
		RequireTicket: true,
		STUNPort:      0,
		TransitPeers: []TransitPeer{
			{NodeID: "ingress-1", WSSURL: "ws://127.0.0.1:1", Secret: sharedSecret},
		},
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	defer srv.Stop(context.Background())
	baseWS := fmt.Sprintf("ws://127.0.0.1:%d", srv.Port())

	hostID := newTestHostIdentity(t)
	ctrl, capKey, _ := registerTestHost(t, baseWS, "", hostID)
	defer ctrl.Close()
	ticket := mintTestGrantTicket(capKey, hostID.fp, "grant_l3")

	// L2: X-Kiki-Relay-Hop: -1 rejected with 400 on /v1/transit.
	negHdr := http.Header{}
	negHdr.Set("X-Kiki-Relay-Hop", "-1")
	_, stNeg, errNeg := dialWS(t, fmt.Sprintf("%s/v1/transit?target=%s&home=ingress-1&rt=%s", baseWS, hostID.fp, url.QueryEscape(ticket)), "", []string{RelayWSSubprotocol}, negHdr)
	if errNeg == nil || stNeg != http.StatusBadRequest {
		t.Fatalf("expected 400 on X-Kiki-Relay-Hop: -1, got status=%d err=%v", stNeg, errNeg)
	}

	// L3: Peer-auth header binds rt, clientIP, and single-use nonce.
	var nb [16]byte
	_, _ = rand.Read(nb[:])
	nonce := hex.EncodeToString(nb[:])
	peerAuth := MintPeerAuthHeader(sharedSecret, "ingress-1", hostID.fp, ticket, "203.0.113.5", time.Now().Unix(), nonce)

	// Mismatched clientIP -> 403
	badIPHdr := http.Header{}
	badIPHdr.Set("X-Kiki-Relay-Hop", "1")
	badIPHdr.Set("X-Kiki-Relay-From", "ingress-1")
	badIPHdr.Set("X-Kiki-Relay-Client-IP", "203.0.113.99")
	badIPHdr.Set("X-Kiki-Relay-Peer-Auth", peerAuth)
	_, stBadIP, errBadIP := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(ticket)), "", []string{RelayWSSubprotocol}, badIPHdr)
	if errBadIP == nil || stBadIP != http.StatusForbidden {
		t.Fatalf("expected 403 on mismatched clientIP in peer auth, got status=%d err=%v", stBadIP, errBadIP)
	}

	// Valid first use succeeds (open a warm pool socket so upgrade completes cleanly).
	pc, _, _, err := openTestPool(t, baseWS, "", capKey, hostID.fp, "")
	if err != nil {
		t.Fatalf("openTestPool: %v", err)
	}
	defer pc.Close()
	goodHdr := http.Header{}
	goodHdr.Set("X-Kiki-Relay-Hop", "1")
	goodHdr.Set("X-Kiki-Relay-From", "ingress-1")
	goodHdr.Set("X-Kiki-Relay-Client-IP", "203.0.113.5")
	goodHdr.Set("X-Kiki-Relay-Peer-Auth", peerAuth)
	c1, st1, err1 := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(ticket)), "", []string{RelayWSSubprotocol}, goodHdr)
	if err1 != nil || st1 != http.StatusSwitchingProtocols {
		t.Fatalf("expected valid peer auth first use to succeed, got status=%d err=%v", st1, err1)
	}
	_ = c1.Close()

	// Exact replay of same peerAuth header -> 403!
	_, stReplay, errReplay := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(ticket)), "", []string{RelayWSSubprotocol}, goodHdr)
	if errReplay == nil || stReplay != http.StatusForbidden {
		t.Fatalf("expected 403 on replayed peer auth nonce, got status=%d err=%v", stReplay, errReplay)
	}
}

func TestM3_GrantTicketExpiryAndHostEpochRevocation(t *testing.T) {
	now := time.Unix(1_750_000_000, 0)
	var nowMu sync.Mutex
	srv, err := StartServer(Config{
		Host:          "127.0.0.1",
		Port:          0,
		RequireTicket: true,
		STUNPort:      0,
		NowFn: func() time.Time {
			nowMu.Lock()
			defer nowMu.Unlock()
			return now
		},
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	defer srv.Stop(context.Background())
	baseWS := fmt.Sprintf("ws://127.0.0.1:%d", srv.Port())

	hostID := newTestHostIdentity(t)
	ctrl, capKey, _ := registerTestHost(t, baseWS, "", hostID)
	defer ctrl.Close()

	// Keep 4 warm pool sockets ready.
	for i := 0; i < 4; i++ {
		pc, _, _, err := openTestPool(t, baseWS, "", capKey, hostID.fp, "")
		if err != nil {
			t.Fatalf("openTestPool %d: %v", i, err)
		}
		defer pc.Close()
	}

	// 1. Expired 4-part grant ticket rejected (403); future 4-part grant accepted (101).
	expiredGrant, err := MintGrantTicket(capKey, hostID.fp, "g_exp", now.Unix()-10, 0)
	if err != nil {
		t.Fatalf("MintGrantTicket: %v", err)
	}
	_, stExp, errExp := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(expiredGrant)), "", []string{RelayWSSubprotocol}, nil)
	if errExp == nil || stExp != http.StatusForbidden {
		t.Fatalf("expected 403 on expired grant ticket, got status=%d err=%v", stExp, errExp)
	}

	validExpGrant, _ := MintGrantTicket(capKey, hostID.fp, "g_valid", now.Unix()+300, 0)
	cValid, stValid, errValid := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(validExpGrant)), "", []string{RelayWSSubprotocol}, nil)
	if errValid != nil || stValid != http.StatusSwitchingProtocols {
		t.Fatalf("expected valid expiring grant to succeed, got status=%d err=%v", stValid, errValid)
	}
	_ = cValid.Close()

	// 2. Host revokes one specific grant ID -> that grant fails while legacy grant still works.
	if err := wsutil.WriteClientText(ctrl, []byte(`{"type":"revoke_grant","grantId":"g_valid"}`)); err != nil {
		t.Fatalf("write revoke_grant: %v", err)
	}
	for {
		raw, _, err := wsutil.ReadServerData(ctrl)
		if err != nil {
			t.Fatalf("read revoke ack: %v", err)
		}
		if bytes.Contains(raw, []byte(`"grant_revoked"`)) {
			break
		}
	}
	_, stRevID, errRevID := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(validExpGrant)), "", []string{RelayWSSubprotocol}, nil)
	if errRevID == nil || stRevID != http.StatusForbidden {
		t.Fatalf("expected 403 on explicitly revoked grantId, got status=%d err=%v", stRevID, errRevID)
	}

	// 3. Host bumps minEpoch to 1 -> legacy 3-part grant rejected; epoch-1 5-part grant accepted.
	legacyGrant := mintTestGrantTicket(capKey, hostID.fp, "g_legacy")
	if err := wsutil.WriteClientText(ctrl, []byte(`{"type":"revoke_grants","minEpoch":1}`)); err != nil {
		t.Fatalf("write revoke_grants: %v", err)
	}
	for {
		raw, _, err := wsutil.ReadServerData(ctrl)
		if err != nil {
			t.Fatalf("read revoke_grants ack: %v", err)
		}
		if bytes.Contains(raw, []byte(`"grants_revoked"`)) {
			break
		}
	}
	_, stLegacy, errLegacy := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(legacyGrant)), "", []string{RelayWSSubprotocol}, nil)
	if errLegacy == nil || stLegacy != http.StatusForbidden {
		t.Fatalf("expected 403 on legacy epoch-0 grant after minEpoch=1, got status=%d err=%v", stLegacy, errLegacy)
	}

	epoch1Grant, _ := MintGrantTicket(capKey, hostID.fp, "g_ep1", now.Unix()+600, 1)
	cEp1, stEp1, errEp1 := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(epoch1Grant)), "", []string{RelayWSSubprotocol}, nil)
	if errEp1 != nil || stEp1 != http.StatusSwitchingProtocols {
		t.Fatalf("expected epoch-1 grant to succeed, got status=%d err=%v", stEp1, errEp1)
	}
	_ = cEp1.Close()
}

func TestL1_STUNGlobalBucketAndActiveBucketPreservation(t *testing.T) {
	now := time.Unix(1_750_000_000, 0)
	limiter := newSTUNRateLimiter(10, 2, 100, 50, func() time.Time { return now })

	victim := netip.MustParseAddr("198.51.100.7")
	// Exhaust victim's burst of 2
	if !limiter.Allow(victim) || !limiter.Allow(victim) {
		t.Fatalf("expected first 2 victim packets allowed")
	}
	if limiter.Allow(victim) {
		t.Fatalf("expected 3rd victim packet denied")
	}

	// Spoof 9000 distinct source IPs: global bucket caps flood at 48 remaining tokens,
	// AND victim's active bucket is never evicted or reset.
	spoofAllowed := 0
	for i := 0; i < 9000; i++ {
		ip := netip.AddrFrom4([4]byte{10, byte(i >> 16), byte(i >> 8), byte(i)})
		if limiter.Allow(ip) {
			spoofAllowed++
		}
	}
	if spoofAllowed > 50 {
		t.Fatalf("global STUN token bucket failed to bound spoofed flood: allowed=%d", spoofAllowed)
	}
	if limiter.Allow(victim) {
		t.Fatalf("victim bucket must remain exhausted after spoofed-IP flood")
	}
}

func TestXFFRightmostSelectionAndBucketMapBound(t *testing.T) {
	now := time.Unix(1_750_000_000, 0)
	var nowMu sync.Mutex
	srv, err := StartServer(Config{
		Host:             "127.0.0.1",
		Port:             0,
		TrustProxy:       true,
		RateLimitPerMin:  3,
		MaxIPRateBuckets: 4,
		RequireTicket:    true,
		STUNPort:         0,
		NowFn: func() time.Time {
			nowMu.Lock()
			defer nowMu.Unlock()
			return now
		},
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	defer srv.Stop(context.Background())
	baseWS := fmt.Sprintf("ws://127.0.0.1:%d", srv.Port())

	// 1. Spoofing left XFF entries while proxy appends real IP 203.0.113.10 must share ONE rate bucket.
	for i := 0; i < 3; i++ {
		hdr := http.Header{}
		hdr.Set("X-Forwarded-For", fmt.Sprintf("198.51.100.%d, 203.0.113.10", i+1))
		_, st, _ := dialWS(t, baseWS+"/v1/stream?target=invalid", "", []string{RelayWSSubprotocol}, hdr)
		if st != http.StatusBadRequest {
			t.Fatalf("req %d expected 400 (admitted), got %d", i, st)
		}
	}
	hdr4 := http.Header{}
	hdr4.Set("X-Forwarded-For", "198.51.100.99, 203.0.113.10")
	_, st4, err4 := dialWS(t, baseWS+"/v1/stream?target=invalid", "", []string{RelayWSSubprotocol}, hdr4)
	if err4 == nil || st4 != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on 4th request with spoofed left XFF, got status=%d err=%v", st4, err4)
	}

	// 2. Bucket map stays strictly bounded at MaxIPRateBuckets=4; 5th unseen IP fails closed with 429.
	for i := 1; i <= 3; i++ {
		hdr := http.Header{}
		hdr.Set("X-Forwarded-For", fmt.Sprintf("203.0.113.%d", 20+i))
		_, st, _ := dialWS(t, baseWS+"/v1/stream?target=invalid", "", []string{RelayWSSubprotocol}, hdr)
		if st != http.StatusBadRequest {
			t.Fatalf("distinct IP #%d expected 400 (admitted), got %d", i, st)
		}
	}
	hdrOverflow := http.Header{}
	hdrOverflow.Set("X-Forwarded-For", "203.0.113.99")
	_, stOverflow, errOverflow := dialWS(t, baseWS+"/v1/stream?target=invalid", "", []string{RelayWSSubprotocol}, hdrOverflow)
	if errOverflow == nil || stOverflow != http.StatusTooManyRequests {
		t.Fatalf("expected 429 when MaxIPRateBuckets=4 full, got status=%d err=%v", stOverflow, errOverflow)
	}
	srv.mu.Lock()
	bucketCount := len(srv.ipRateBuckets)
	srv.mu.Unlock()
	if bucketCount != 4 {
		t.Fatalf("expected ipRateBuckets capped at 4, got %d", bucketCount)
	}

	// 3. Advance clock > 1 minute -> expired buckets pruned deterministically and new IP admitted.
	nowMu.Lock()
	now = now.Add(65 * time.Second)
	nowMu.Unlock()
	_, stAfterPrune, _ := dialWS(t, baseWS+"/v1/stream?target=invalid", "", []string{RelayWSSubprotocol}, hdrOverflow)
	if stAfterPrune != http.StatusBadRequest {
		t.Fatalf("expected new IP admitted after expired buckets pruned, got %d", stAfterPrune)
	}
}

func TestLens6_IdlePoolHostShrinkEvictsDeadSocketsAndNeverHandsThemToClients(t *testing.T) {
	srv, err := StartServer(Config{
		Host:          "127.0.0.1",
		Port:          0,
		BaseWarmPool:  2,
		MaxWarmPool:   8,
		RequireTicket: true,
		STUNPort:      0,
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	defer srv.Stop(context.Background())
	baseWS := fmt.Sprintf("ws://127.0.0.1:%d", srv.Port())

	hostID := newTestHostIdentity(t)
	ctrlConn, capKey, _ := registerTestHost(t, baseWS, "", hostID)
	defer ctrlConn.Close()
	grantTicket := mintTestGrantTicket(capKey, hostID.fp, "grant_lens6")

	// Control responder handles burst `open` fallback after the 2 remaining live sockets are consumed.
	var ctrlWg sync.WaitGroup
	ctrlWg.Add(1)
	go func() {
		defer ctrlWg.Done()
		for {
			raw, op, err := wsutil.ReadServerData(ctrlConn)
			if err != nil {
				return
			}
			if op != ws.OpText {
				continue
			}
			var msg struct {
				Type   string `json:"type"`
				Ticket string `json:"ticket"`
			}
			if json.Unmarshal(raw, &msg) == nil && msg.Type == "open" && msg.Ticket != "" {
				pConn, _, _, err := openTestPool(t, baseWS, "", capKey, hostID.fp, msg.Ticket)
				if err == nil {
					go func(c net.Conn) {
						defer c.Close()
						_, _, _ = wsutil.ReadServerData(c) // activate
						d, op, err := wsutil.ReadServerData(c)
						if err == nil && op == ws.OpBinary {
							_ = wsutil.WriteClientBinary(c, append([]byte("open-echo:"), d...))
						}
					}(pConn)
				}
			}
		}
	}()

	// Open 4 idle pool sockets (simulating post-burst adaptive warm pool).
	pools := make([]net.Conn, 4)
	for i := 0; i < 4; i++ {
		pc, _, _, err := openTestPool(t, baseWS, "", capKey, hostID.fp, "")
		if err != nil {
			t.Fatalf("openTestPool %d: %v", i, err)
		}
		pools[i] = pc
		defer pc.Close()
	}

	// Wait until all 4 are registered in idlePool.
	wait4 := time.Now().Add(1 * time.Second)
	for time.Now().Before(wait4) && srv.Stats().WarmSockets < 4 {
		time.Sleep(5 * time.Millisecond)
	}
	if got := srv.Stats().WarmSockets; got != 4 {
		t.Fatalf("expected 4 warm sockets before shrink, got %d", got)
	}

	// Start echo handlers on the 2 newer live sockets (pools[2] & pools[3]).
	for i := 2; i < 4; i++ {
		go func(idx int, c net.Conn) {
			defer c.Close()
			raw, op, err := wsutil.ReadServerData(c)
			if err != nil || op != ws.OpText || !bytes.Contains(raw, []byte(`"activate"`)) {
				return
			}
			d, op, err := wsutil.ReadServerData(c)
			if err == nil && op == ws.OpBinary {
				_ = wsutil.WriteClientBinary(c, append([]byte(fmt.Sprintf("warm%d-echo:", idx)), d...))
			}
		}(i, pools[i])
	}

	// Simulate Node `ws` host-side adaptive pool shrink: send Close(1000, "pool shrink")
	// on the 2 oldest idle sockets (pools[0], pools[1]) WITHOUT tearing down TCP first.
	for i := 0; i < 2; i++ {
		var closeMu sync.Mutex
		writeWSClose(pools[i], &closeMu, ws.StateClientSide, ws.StatusNormalClosure, "pool shrink")
	}

	// Relay's idle watcher must immediately read the Close frames, reply with Close ack,
	// and evict both dead sockets from entry.idlePool (WarmSockets: 4 -> 2).
	deadline := time.Now().Add(1 * time.Second)
	for time.Now().Before(deadline) && srv.Stats().WarmSockets != 2 {
		time.Sleep(10 * time.Millisecond)
	}
	if got := srv.Stats().WarmSockets; got != 2 {
		t.Fatalf("expected WarmSockets to drop from 4 to 2 immediately after host pool shrink, got %d", got)
	}

	// Subsequent 4 client connections (2 warm + 2 open fallback) must ALL succeed 100% cleanly!
	for i := 0; i < 4; i++ {
		c, status, err := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(grantTicket)), "", []string{RelayWSSubprotocol}, nil)
		if err != nil || status != http.StatusSwitchingProtocols {
			t.Fatalf("post-shrink client #%d dial failed: status=%d err=%v", i, status, err)
		}
		payload := []byte(fmt.Sprintf("probe-%d", i))
		if err := wsutil.WriteClientBinary(c, payload); err != nil {
			_ = c.Close()
			t.Fatalf("post-shrink client #%d write failed: %v", i, err)
		}
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		got, op, err := wsutil.ReadServerData(c)
		_ = c.Close()
		if err != nil || op != ws.OpBinary || !bytes.HasSuffix(got, payload) {
			t.Fatalf("post-shrink client #%d failed (dead pool socket handed off?): op=%v got=%q err=%v", i, op, string(got), err)
		}
	}

	_ = ctrlConn.Close()
	ctrlWg.Wait()
}

func TestLens6_WaiterTimeoutNeverLeaksConcurrentlyDeliveredPoolSocket(t *testing.T) {
	srv, err := StartServer(Config{
		Host:            "127.0.0.1",
		Port:            0,
		OpenPoolTimeout: 35 * time.Millisecond,
		RequireTicket:   true,
		STUNPort:        0,
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	defer srv.Stop(context.Background())
	baseWS := fmt.Sprintf("ws://127.0.0.1:%d", srv.Port())

	hostID := newTestHostIdentity(t)
	ctrlConn, capKey, _ := registerTestHost(t, baseWS, "", hostID)
	defer ctrlConn.Close()
	grantTicket := mintTestGrantTicket(capKey, hostID.fp, "grant_race_waiter")

	// Host deliberately races pool delivery right around OpenPoolTimeout (35ms).
	var ctrlWg sync.WaitGroup
	ctrlWg.Add(1)
	go func() {
		defer ctrlWg.Done()
		for {
			raw, op, err := wsutil.ReadServerData(ctrlConn)
			if err != nil {
				return
			}
			if op != ws.OpText {
				continue
			}
			var msg struct {
				Type   string `json:"type"`
				Ticket string `json:"ticket"`
			}
			if json.Unmarshal(raw, &msg) == nil && msg.Type == "open" && msg.Ticket != "" {
				go func(ticket string) {
					time.Sleep(35 * time.Millisecond)
					pc, _, _, err := openTestPool(t, baseWS, "", capKey, hostID.fp, ticket)
					if err == nil {
						// Read until server closes (either after activate or after timeout drain).
						_ = pc.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
						_, _, _ = wsutil.ReadServerData(pc)
						_ = pc.Close()
					}
				}(msg.Ticket)
			}
		}
	}()

	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c, _, err := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(grantTicket)), "", []string{RelayWSSubprotocol}, nil)
			if err != nil {
				return
			}
			_ = c.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
			_, _, _ = wsutil.ReadServerData(c)
			_ = c.Close()
		}()
	}
	wg.Wait()

	// Wait briefly for all server stream goroutines & timed-out pool sockets to close cleanly.
	_ = ctrlConn.Close()
	ctrlWg.Wait()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		srv.mu.Lock()
		remaining := len(srv.activeConns)
		srv.mu.Unlock()
		if remaining == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	srv.mu.Lock()
	remaining := len(srv.activeConns)
	srv.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("leaked %d tracked connections after waiter timeout race", remaining)
	}
}
