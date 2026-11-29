package relay

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/gobwas/ws"
	"github.com/gobwas/ws/wsutil"
)

type testHostIdentity struct {
	priv    *ecdsa.PrivateKey
	spkiDer []byte
	fp      string
}

func newTestHostIdentity(t *testing.T) *testHostIdentity {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate p256: %v", err)
	}
	spki, err := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	if err != nil {
		t.Fatalf("marshal spki: %v", err)
	}
	sum := sha256.Sum256(spki)
	return &testHostIdentity{
		priv:    priv,
		spkiDer: spki,
		fp:      hex.EncodeToString(sum[:]),
	}
}

func mintTestPairingTicket(capKeyHex, fp string, expSec int64) string {
	key, _ := hex.DecodeString(capKeyHex)
	h := hmac.New(sha256.New, key)
	h.Write([]byte(fmt.Sprintf("pair:%s:%d", fp, expSec)))
	return fmt.Sprintf("p.%d.%s", expSec, hex.EncodeToString(h.Sum(nil)))
}

func mintTestGrantTicket(capKeyHex, fp, grantID string) string {
	key, _ := hex.DecodeString(capKeyHex)
	h := hmac.New(sha256.New, key)
	h.Write([]byte(fmt.Sprintf("grant:%s:%s", fp, grantID)))
	return fmt.Sprintf("g.%s.%s", grantID, hex.EncodeToString(h.Sum(nil)))
}

func mintTestPoolToken(capKeyHex, fp, nonce, ticket string) string {
	key, _ := hex.DecodeString(capKeyHex)
	h := hmac.New(sha256.New, key)
	h.Write([]byte(fmt.Sprintf("pool:%s:%s:%s", fp, nonce, ticket)))
	return hex.EncodeToString(h.Sum(nil))
}

func dialWS(t *testing.T, rawURL string, token string, protocols []string, extraHeaders http.Header) (net.Conn, int, error) {
	t.Helper()
	hdr := http.Header{}
	if token != "" {
		hdr.Set("Authorization", "Bearer "+token)
	}
	for k, vals := range extraHeaders {
		for _, v := range vals {
			hdr.Add(k, v)
		}
	}
	var status int
	d := ws.Dialer{
		Timeout:   5 * time.Second,
		Protocols: protocols,
		Header:    ws.HandshakeHeaderHTTP(hdr),
		OnStatusError: func(code int, _ []byte, _ io.Reader) {
			status = code
		},
	}
	conn, br, _, err := d.Dial(context.Background(), rawURL)
	if err != nil {
		return nil, status, err
	}
	return wrapBufferedConn(conn, br), http.StatusSwitchingProtocols, nil
}

func registerTestHost(t *testing.T, baseWS string, token string, id *testHostIdentity) (net.Conn, string, map[string]any) {
	t.Helper()
	conn, _, err := dialWS(t, baseWS+"/v1/host", token, []string{RelayWSSubprotocol}, nil)
	if err != nil {
		t.Fatalf("dial /v1/host: %v", err)
	}
	raw, op, err := wsutil.ReadServerData(conn)
	if err != nil || op != ws.OpText {
		t.Fatalf("read challenge: op=%v err=%v", op, err)
	}
	var ch struct {
		Type  string `json:"type"`
		Nonce string `json:"nonce"`
		Ts    int64  `json:"ts"`
	}
	if err := json.Unmarshal(raw, &ch); err != nil || ch.Type != "challenge" {
		t.Fatalf("invalid challenge %s: %v", string(raw), err)
	}

	originPath, err := CanonicalOriginPath(baseWS)
	if err != nil {
		t.Fatalf("originPath: %v", err)
	}
	preimage := fmt.Sprintf("kiki-relay-host-v1:%s:%s:%s:%d", originPath, id.fp, ch.Nonce, ch.Ts)
	digest := sha256.Sum256([]byte(preimage))
	sig, err := ecdsa.SignASN1(rand.Reader, id.priv, digest[:])
	if err != nil {
		t.Fatalf("sign: %v", err)
	}

	regPayload, _ := json.Marshal(map[string]any{
		"type":      "register",
		"spkiDer":   base64.StdEncoding.EncodeToString(id.spkiDer),
		"signature": base64.StdEncoding.EncodeToString(sig),
	})
	if err := wsutil.WriteClientText(conn, regPayload); err != nil {
		t.Fatalf("write register: %v", err)
	}
	rawReg, op, err := wsutil.ReadServerData(conn)
	if err != nil || op != ws.OpText {
		t.Fatalf("read registered: op=%v err=%v", op, err)
	}
	var reg map[string]any
	if err := json.Unmarshal(rawReg, &reg); err != nil || reg["type"] != "registered" {
		t.Fatalf("invalid registered %s: %v", string(rawReg), err)
	}
	capKey, _ := reg["capKey"].(string)
	if !hex64Re.MatchString(capKey) {
		t.Fatalf("bad capKey: %q", capKey)
	}
	return conn, capKey, reg
}

func openTestPool(t *testing.T, baseWS, token, capKey, fp, ticket string) (net.Conn, string, int, error) {
	t.Helper()
	var nb [16]byte
	_, _ = rand.Read(nb[:])
	nonce := hex.EncodeToString(nb[:])
	return openTestPoolWithNonce(t, baseWS, token, capKey, fp, nonce, ticket)
}

func openTestPoolWithNonce(t *testing.T, baseWS, token, capKey, fp, nonce, ticket string) (net.Conn, string, int, error) {
	t.Helper()
	poolToken := mintTestPoolToken(capKey, fp, nonce, ticket)
	q := url.Values{}
	q.Set("fp", fp)
	q.Set("nonce", nonce)
	q.Set("poolToken", poolToken)
	if ticket != "" {
		q.Set("ticket", ticket)
	}
	conn, status, err := dialWS(t, baseWS+"/v1/pool?"+q.Encode(), token, []string{RelayWSSubprotocol}, nil)
	return conn, nonce, status, err
}

func TestV1V2WireCompatWarmPoolAndLargeFrames(t *testing.T) {
	srv, err := StartServer(Config{
		Host:          "127.0.0.1",
		Port:          0,
		BasePath:      "/kiki-relay",
		NodeID:        "sg-1",
		Region:        "SG",
		HostToken:     "host-secret",
		Secret:        "unit-secret",
		RequireTicket: true,
		STUNPort:      0,
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	defer srv.Stop(context.Background())

	baseHTTP := fmt.Sprintf("http://127.0.0.1:%d/kiki-relay", srv.Port())
	baseWS := fmt.Sprintf("ws://127.0.0.1:%d/kiki-relay", srv.Port())

	// 1. /v1/probe metadata
	resp, err := http.Get(baseHTTP + "/v1/probe")
	if err != nil {
		t.Fatalf("GET /v1/probe: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 || resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("unexpected probe status/headers: %d %v", resp.StatusCode, resp.Header)
	}
	var probe map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&probe); err != nil {
		t.Fatalf("decode probe: %v", err)
	}
	if probe["ok"] != true || probe["version"] != float64(2) || probe["impl"] != "go" || probe["nodeId"] != "sg-1" || probe["region"] != "SG" {
		t.Fatalf("unexpected probe payload: %+v", probe)
	}

	// 2. Wrong bearer rejected with 401
	_, status, err := dialWS(t, baseWS+"/v1/host", "wrong-token", []string{RelayWSSubprotocol}, nil)
	if err == nil || status != http.StatusUnauthorized {
		t.Fatalf("expected 401 on wrong token, got status=%d err=%v", status, err)
	}

	// 3. Register host
	hostID := newTestHostIdentity(t)
	ctrlConn, capKey, reg := registerTestHost(t, baseWS, "host-secret", hostID)
	defer ctrlConn.Close()
	if reg["nodeId"] != "sg-1" || reg["region"] != "SG" {
		t.Fatalf("expected v2 registered hints, got %+v", reg)
	}

	// 4. Open warm pool socket + verify nonce replay is rejected (403)
	poolConn, warmNonce, _, err := openTestPool(t, baseWS, "host-secret", capKey, hostID.fp, "")
	if err != nil {
		t.Fatalf("open warm pool: %v", err)
	}
	defer poolConn.Close()

	_, _, replayStatus, replayErr := openTestPoolWithNonce(t, baseWS, "host-secret", capKey, hostID.fp, warmNonce, "")
	if replayErr == nil || replayStatus != http.StatusForbidden {
		t.Fatalf("expected 403 on replayed nonce, got status=%d err=%v", replayStatus, replayErr)
	}

	// 5. Unticketed stream rejected with 403
	_, unticketStatus, unticketErr := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s", baseWS, hostID.fp), "", []string{RelayWSSubprotocol}, nil)
	if unticketErr == nil || unticketStatus != http.StatusForbidden {
		t.Fatalf("expected 403 on unticketed stream, got status=%d err=%v", unticketStatus, unticketErr)
	}

	// 6. Warm pool 0ms handoff + >64KiB binary frame streaming over 32KiB pooled copy buffer
	var activateReceived sync.WaitGroup
	activateReceived.Add(1)
	go func() {
		raw, op, err := wsutil.ReadServerData(poolConn)
		if err == nil && op == ws.OpText && bytes.Contains(raw, []byte(`"activate"`)) {
			activateReceived.Done()
		}
		for {
			data, op, err := wsutil.ReadServerData(poolConn)
			if err != nil {
				return
			}
			if op == ws.OpBinary {
				_ = wsutil.WriteClientBinary(poolConn, append([]byte("echo:"), data...))
			}
		}
	}()

	pairTicket := mintTestPairingTicket(capKey, hostID.fp, time.Now().Unix()+600)
	clientConn, _, err := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(pairTicket)), "", []string{RelayWSSubprotocol}, nil)
	if err != nil {
		t.Fatalf("dial /v1/stream: %v", err)
	}
	defer clientConn.Close()

	activateReceived.Wait()

	// Control receives replenish
	replenishRaw, _, err := wsutil.ReadServerData(ctrlConn)
	if err != nil || !bytes.Contains(replenishRaw, []byte(`"replenish"`)) {
		t.Fatalf("expected replenish on control, got %s err=%v", string(replenishRaw), err)
	}

	// Send 128 KiB binary payload to exercise chunked 32 KiB buffer streaming + masking
	bigPayload := bytes.Repeat([]byte("A"), 128*1024)
	if err := wsutil.WriteClientBinary(clientConn, bigPayload); err != nil {
		t.Fatalf("write big binary: %v", err)
	}
	echoed, op, err := wsutil.ReadServerData(clientConn)
	if err != nil || op != ws.OpBinary {
		t.Fatalf("read echoed binary: op=%v err=%v", op, err)
	}
	if !bytes.Equal(echoed, append([]byte("echo:"), bigPayload...)) {
		t.Fatalf("echoed payload mismatch: len=%d", len(echoed))
	}
}

func TestAdaptiveBurstPoolAndIdleShrink(t *testing.T) {
	srv, err := StartServer(Config{
		Host:              "127.0.0.1",
		Port:              0,
		BaseWarmPool:      2,
		MaxWarmPool:       8,
		IdleShrinkAfter:   120 * time.Millisecond,
		HousekeepInterval: 50 * time.Millisecond,
		RequireTicket:     true,
		STUNPort:          0,
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	defer srv.Stop(context.Background())

	baseWS := fmt.Sprintf("ws://127.0.0.1:%d", srv.Port())
	hostID := newTestHostIdentity(t)
	ctrlConn, capKey, _ := registerTestHost(t, baseWS, "", hostID)
	defer ctrlConn.Close()

	// Push 5 idle sockets -> should shrink back down to BaseWarmPool (2) after IdleShrinkAfter
	var idleConns []net.Conn
	for i := 0; i < 5; i++ {
		c, _, _, err := openTestPool(t, baseWS, "", capKey, hostID.fp, "")
		if err != nil {
			t.Fatalf("open idle %d: %v", i, err)
		}
		idleConns = append(idleConns, c)
	}
	defer func() {
		for _, c := range idleConns {
			_ = c.Close()
		}
	}()

	waitWarm := time.Now().Add(1 * time.Second)
	for time.Now().Before(waitWarm) && srv.Stats().WarmSockets < 5 {
		time.Sleep(5 * time.Millisecond)
	}
	if got := srv.Stats().WarmSockets; got != 5 {
		t.Fatalf("expected 5 warm sockets initially, got %d", got)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if srv.Stats().WarmSockets == 2 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if got := srv.Stats().WarmSockets; got != 2 {
		t.Fatalf("expected idle pool to shrink to 2, got %d", got)
	}

	// Drain the 2 warm sockets and trigger concurrent burst misses -> verify open.count scales > 1
	grantTicket := mintTestGrantTicket(capKey, hostID.fp, "grant_burst")
	var openedCounts []int
	var mu sync.Mutex
	var ctrlStop sync.WaitGroup
	ctrlStop.Add(1)
	go func() {
		defer ctrlStop.Done()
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
				Count  int    `json:"count"`
			}
			if json.Unmarshal(raw, &msg) == nil && msg.Type == "open" {
				mu.Lock()
				openedCounts = append(openedCounts, msg.Count)
				mu.Unlock()
				// Delay slightly so concurrent clients pile into waiters before responding
				time.Sleep(40 * time.Millisecond)
				pConn, _, _, err := openTestPool(t, baseWS, "", capKey, hostID.fp, msg.Ticket)
				if err == nil {
					go func(c net.Conn) {
						defer c.Close()
						_, _, _ = wsutil.ReadServerData(c) // activate
						d, _, err := wsutil.ReadServerData(c)
						if err == nil {
							_ = wsutil.WriteClientBinary(c, append([]byte("burst:"), d...))
						}
					}(pConn)
				}
			}
		}
	}()

	// Consume the 2 warm sockets quickly
	for i := 0; i < 2; i++ {
		c, _, err := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(grantTicket)), "", []string{RelayWSSubprotocol}, nil)
		if err != nil {
			t.Fatalf("consume warm %d: %v", i, err)
		}
		_ = c.Close()
	}

	// Burst 4 concurrent clients when pool is empty
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			c, _, err := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(grantTicket)), "", []string{RelayWSSubprotocol}, nil)
			if err != nil {
				t.Errorf("burst client %d dial: %v", idx, err)
				return
			}
			defer c.Close()
			msg := []byte(fmt.Sprintf("hi-%d", idx))
			if err := wsutil.WriteClientBinary(c, msg); err != nil {
				t.Errorf("burst client %d write: %v", idx, err)
				return
			}
			got, _, err := wsutil.ReadServerData(c)
			if err != nil || !bytes.Equal(got, append([]byte("burst:"), msg...)) {
				t.Errorf("burst client %d echo mismatch: got=%q err=%v", idx, string(got), err)
			}
		}(i)
	}
	wg.Wait()

	mu.Lock()
	maxCount := 0
	for _, c := range openedCounts {
		if c > maxCount {
			maxCount = c
		}
	}
	mu.Unlock()
	if maxCount < 2 {
		t.Fatalf("expected adaptive open count >= 2 under concurrent burst, got counts=%v", openedCounts)
	}
	_ = ctrlConn.Close()
	ctrlStop.Wait()
}

func TestSTUNBindingAndRateLimit(t *testing.T) {
	stunSrv, err := StartSTUNServer("127.0.0.1:0", 20, 5)
	if err != nil {
		t.Fatalf("StartSTUNServer: %v", err)
	}
	defer stunSrv.Close()

	client, err := net.DialUDP("udp", nil, stunSrv.Addr())
	if err != nil {
		t.Fatalf("DialUDP: %v", err)
	}
	defer client.Close()

	makeBindingReq := func() ([]byte, [12]byte) {
		pkt := make([]byte, 20)
		binary.BigEndian.PutUint16(pkt[0:2], stunBindingRequest)
		binary.BigEndian.PutUint16(pkt[2:4], 0)
		binary.BigEndian.PutUint32(pkt[4:8], stunMagicCookie)
		var tx [12]byte
		_, _ = rand.Read(tx[:])
		copy(pkt[8:20], tx[:])
		return pkt, tx
	}

	// 1. Valid Binding Request -> XOR-MAPPED-ADDRESS matches client local addr
	req, tx := makeBindingReq()
	if _, err := client.Write(req); err != nil {
		t.Fatalf("write stun: %v", err)
	}
	_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 256)
	n, err := client.Read(buf)
	if err != nil {
		t.Fatalf("read stun response: %v", err)
	}
	if n < 32 || binary.BigEndian.Uint16(buf[0:2]) != stunBindingResponse || binary.BigEndian.Uint32(buf[4:8]) != stunMagicCookie || !bytes.Equal(buf[8:20], tx[:]) {
		t.Fatalf("invalid stun response header len=%d", n)
	}
	// Parse XOR-MAPPED-ADDRESS (attr 0x0020)
	attrType := binary.BigEndian.Uint16(buf[20:22])
	attrLen := binary.BigEndian.Uint16(buf[22:24])
	if attrType != stunAttrXorMapped || attrLen != 8 || buf[25] != 0x01 {
		t.Fatalf("unexpected xor-mapped attr: type=0x%x len=%d family=%d", attrType, attrLen, buf[25])
	}
	xPort := binary.BigEndian.Uint16(buf[26:28]) ^ uint16(stunMagicCookie>>16)
	localUDP := client.LocalAddr().(*net.UDPAddr)
	if int(xPort) != localUDP.Port {
		t.Fatalf("decoded stun port %d != client port %d", xPort, localUDP.Port)
	}
	var magic [4]byte
	binary.BigEndian.PutUint32(magic[:], stunMagicCookie)
	decodedIP := net.IPv4(buf[28]^magic[0], buf[29]^magic[1], buf[30]^magic[2], buf[31]^magic[3])
	if !decodedIP.Equal(net.IPv4(127, 0, 0, 1)) {
		t.Fatalf("decoded stun ip %v != 127.0.0.1", decodedIP)
	}

	// 2. Non-Binding (TURN Allocate 0x0003) silently ignored
	turnPkt := make([]byte, 20)
	binary.BigEndian.PutUint16(turnPkt[0:2], 0x0003)
	binary.BigEndian.PutUint32(turnPkt[4:8], stunMagicCookie)
	_, _ = client.Write(turnPkt)
	_ = client.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
	if _, err := client.Read(buf); err == nil {
		t.Fatalf("expected non-Binding TURN packet to be dropped")
	}

	// 3. Burst rate limit (>5 burst packets immediately -> excess dropped)
	replies := 0
	for i := 0; i < 12; i++ {
		p, _ := makeBindingReq()
		_, _ = client.Write(p)
	}
	for i := 0; i < 12; i++ {
		_ = client.SetReadDeadline(time.Now().Add(80 * time.Millisecond))
		if _, err := client.Read(buf); err != nil {
			break
		}
		replies++
	}
	if replies >= 12 || replies < 1 {
		t.Fatalf("expected rate limiter to cap replies below 12, got %d", replies)
	}
}

func TestOneLegTransitAndLoopAndUnlistedRejection(t *testing.T) {
	sharedPeerSecret := "eu-sg-inter-relay-secret-v2"

	// Start Home Relay (sg-1) with ingress peer eu-1 allowlisted
	homeSrv, err := StartServer(Config{
		Host:          "127.0.0.1",
		Port:          0,
		NodeID:        "sg-1",
		Region:        "SG",
		Secret:        "home-only-secret-never-shared",
		RequireTicket: true,
		STUNPort:      0,
		TransitPeers: []TransitPeer{
			{NodeID: "eu-1", WSSURL: "ws://127.0.0.1:1", Secret: sharedPeerSecret},
		},
	})
	if err != nil {
		t.Fatalf("start home: %v", err)
	}
	defer homeSrv.Stop(context.Background())

	homeWS := fmt.Sprintf("ws://127.0.0.1:%d", homeSrv.Port())

	// Start Ingress Relay (eu-1) with static 1-leg transit peer sg-1
	ingressSrv, err := StartServer(Config{
		Host:          "127.0.0.1",
		Port:          0,
		NodeID:        "eu-1",
		Region:        "EU",
		Secret:        "ingress-distinct-secret",
		RequireTicket: true,
		STUNPort:      0,
		TransitPeers: []TransitPeer{
			{NodeID: "sg-1", WSSURL: homeWS, Secret: sharedPeerSecret},
		},
	})
	if err != nil {
		t.Fatalf("start ingress: %v", err)
	}
	defer ingressSrv.Stop(context.Background())

	ingressWS := fmt.Sprintf("ws://127.0.0.1:%d", ingressSrv.Port())

	// Register Host on Home Relay (sg-1) and consume the REAL iat minted in registered.transitIngress!
	hostID := newTestHostIdentity(t)
	ctrlConn, homeCapKey, homeReg := registerTestHost(t, homeWS, "", hostID)
	defer ctrlConn.Close()

	rawIngress, ok := homeReg["transitIngress"].([]any)
	if !ok || len(rawIngress) != 1 {
		t.Fatalf("expected 1 transitIngress hint on home registered, got %+v", homeReg["transitIngress"])
	}
	ingressHint, _ := rawIngress[0].(map[string]any)
	validIAT, _ := ingressHint["iat"].(string)
	if validIAT == "" {
		t.Fatalf("expected Home Relay to mint non-empty iat in registered.transitIngress, got %+v", ingressHint)
	}

	poolConn, _, _, err := openTestPool(t, homeWS, "", homeCapKey, hostID.fp, "")
	if err != nil {
		t.Fatalf("open home pool: %v", err)
	}
	defer poolConn.Close()
	go func() {
		_, _, _ = wsutil.ReadServerData(poolConn) // activate
		for {
			data, op, err := wsutil.ReadServerData(poolConn)
			if err != nil {
				return
			}
			if op == ws.OpBinary {
				_ = wsutil.WriteClientBinary(poolConn, append([]byte("via-home:"), data...))
			}
		}
	}()

	homeGrantTicket := mintTestGrantTicket(homeCapKey, hostID.fp, "grant_eu_sg")

	// 1. Unlisted home peer rejected (403)
	qUnlisted := url.Values{"target": {hostID.fp}, "home": {"evil-relay"}, "iat": {validIAT}, "rt": {homeGrantTicket}}
	_, stUnlisted, err := dialWS(t, ingressWS+"/v1/transit?"+qUnlisted.Encode(), "", []string{RelayWSSubprotocol}, nil)
	if err == nil || stUnlisted != http.StatusForbidden {
		t.Fatalf("expected 403 for unlisted transit peer, got %d %v", stUnlisted, err)
	}

	// 2. Multi-hop loop rejected (X-Kiki-Relay-Hop: 1 -> 400)
	loopHdr := http.Header{}
	loopHdr.Set("X-Kiki-Relay-Hop", "1")
	qValid := url.Values{"target": {hostID.fp}, "home": {"sg-1"}, "iat": {validIAT}, "rt": {homeGrantTicket}}
	_, stLoop, err := dialWS(t, ingressWS+"/v1/transit?"+qValid.Encode(), "", []string{RelayWSSubprotocol}, loopHdr)
	if err == nil || stLoop != http.StatusBadRequest {
		t.Fatalf("expected 400 for multi-hop loop, got %d %v", stLoop, err)
	}

	// 3. Valid iat + INVALID home rt rejected (403) — proves Home independently verifies rt!
	qBadRT := url.Values{"target": {hostID.fp}, "home": {"sg-1"}, "iat": {validIAT}, "rt": {"g.fake.0000000000000000000000000000000000000000000000000000000000000000"}}
	_, stBadRT, err := dialWS(t, ingressWS+"/v1/transit?"+qBadRT.Encode(), "", []string{RelayWSSubprotocol}, nil)
	if err == nil || stBadRT != http.StatusForbidden {
		t.Fatalf("expected 403 when home rt invalid, got %d %v", stBadRT, err)
	}

	// 4. Valid 1-leg transit succeeds end-to-end!
	clientConn, _, err := dialWS(t, ingressWS+"/v1/transit?"+qValid.Encode(), "", []string{RelayWSSubprotocol}, nil)
	if err != nil {
		t.Fatalf("dial valid 1-leg transit: %v", err)
	}
	defer clientConn.Close()

	if err := wsutil.WriteClientBinary(clientConn, []byte("hello-asia-europe")); err != nil {
		t.Fatalf("write transit: %v", err)
	}
	got, op, err := wsutil.ReadServerData(clientConn)
	if err != nil || op != ws.OpBinary || string(got) != "via-home:hello-asia-europe" {
		t.Fatalf("unexpected transit echo: op=%v got=%q err=%v", op, string(got), err)
	}
}

func TestPersistentSecretSurvivesRestart(t *testing.T) {
	stateDir := t.TempDir()
	hostID := newTestHostIdentity(t)

	// Boot 1: generates persisted secret in stateDir/secret
	srv1, err := StartServer(Config{
		Host:          "127.0.0.1",
		Port:          0,
		StateDir:      stateDir,
		RequireTicket: true,
		STUNPort:      0,
	})
	if err != nil {
		t.Fatalf("start srv1: %v", err)
	}
	ws1 := fmt.Sprintf("ws://127.0.0.1:%d", srv1.Port())
	ctrl1, capKey1, _ := registerTestHost(t, ws1, "", hostID)
	grantTicket := mintTestGrantTicket(capKey1, hostID.fp, "grant_persistent_01")
	_ = ctrl1.Close()
	_ = srv1.Stop(context.Background())

	secretFile := filepath.Join(stateDir, "secret")
	info, err := os.Stat(secretFile)
	if err != nil {
		t.Fatalf("expected persisted secret file: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("expected secret file mode 0600, got %o", info.Mode().Perm())
	}

	// Boot 2: reloads secret from stateDir/secret -> capKey identical & old grant ticket still works!
	srv2, err := StartServer(Config{
		Host:          "127.0.0.1",
		Port:          0,
		StateDir:      stateDir,
		RequireTicket: true,
		STUNPort:      0,
	})
	if err != nil {
		t.Fatalf("start srv2: %v", err)
	}
	defer srv2.Stop(context.Background())
	ws2 := fmt.Sprintf("ws://127.0.0.1:%d", srv2.Port())
	ctrl2, capKey2, _ := registerTestHost(t, ws2, "", hostID)
	defer ctrl2.Close()

	if capKey2 != capKey1 {
		t.Fatalf("capKey changed across restart: %s != %s", capKey2, capKey1)
	}

	pool2, _, _, err := openTestPool(t, ws2, "", capKey2, hostID.fp, "")
	if err != nil {
		t.Fatalf("open pool2: %v", err)
	}
	defer pool2.Close()
	go func() {
		_, _, _ = wsutil.ReadServerData(pool2)
		d, _, err := wsutil.ReadServerData(pool2)
		if err == nil {
			_ = wsutil.WriteClientBinary(pool2, append([]byte("reloaded:"), d...))
		}
	}()

	client2, _, err := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", ws2, hostID.fp, url.QueryEscape(grantTicket)), "", []string{RelayWSSubprotocol}, nil)
	if err != nil {
		t.Fatalf("old grant ticket rejected after restart: %v", err)
	}
	defer client2.Close()
	if err := wsutil.WriteClientBinary(client2, []byte("ok")); err != nil {
		t.Fatalf("write client2: %v", err)
	}
	got, _, err := wsutil.ReadServerData(client2)
	if err != nil || string(got) != "reloaded:ok" {
		t.Fatalf("unexpected reply after restart: %q err=%v", string(got), err)
	}
}

func TestOversizedFrameAndPerHostCaps(t *testing.T) {
	srv, err := StartServer(Config{
		Host:              "127.0.0.1",
		Port:              0,
		MaxStreamsPerHost: 2,
		MaxPendingWaiters: 1,
		RequireTicket:     true,
		STUNPort:          0,
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	defer srv.Stop(context.Background())

	baseWS := fmt.Sprintf("ws://127.0.0.1:%d", srv.Port())
	hostID := newTestHostIdentity(t)
	ctrlConn, capKey, _ := registerTestHost(t, baseWS, "", hostID)
	defer ctrlConn.Close()

	// 1. Frame > 4 MiB rejected cleanly
	poolConn, _, _, err := openTestPool(t, baseWS, "", capKey, hostID.fp, "")
	if err != nil {
		t.Fatalf("open pool: %v", err)
	}
	defer poolConn.Close()

	ticket := mintTestGrantTicket(capKey, hostID.fp, "grant_cap")
	client1, _, err := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(ticket)), "", []string{RelayWSSubprotocol}, nil)
	if err != nil {
		t.Fatalf("dial client1: %v", err)
	}
	defer client1.Close()

	// Send header declaring > 4 MiB frame directly without needing to transfer 4 MiB
	oversizedHdr := ws.Header{
		Fin:    true,
		OpCode: ws.OpBinary,
		Masked: true,
		Mask:   [4]byte{1, 2, 3, 4},
		Length: MaxStreamFrameBytes + 1,
	}
	if err := ws.WriteHeader(client1, oversizedHdr); err != nil {
		t.Fatalf("write oversized header: %v", err)
	}
	_ = client1.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, op, err := wsutil.ReadServerData(client1)
	if err == nil && op != ws.OpClose {
		t.Fatalf("expected close/error on >4MiB frame, got op=%v", op)
	}
	_ = client1.Close()
	_ = poolConn.Close()

	// Wait briefly for stream slot release
	time.Sleep(50 * time.Millisecond)

	// 2. Pool empty: 1st client takes the single waiter slot; 2nd client hits MaxPendingWaiters=1 -> 503
	waiterClient, _, err := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(ticket)), "", []string{RelayWSSubprotocol}, nil)
	if err != nil {
		t.Fatalf("dial waiter1: %v", err)
	}
	defer waiterClient.Close()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && srv.Stats().PendingWaiters < 1 {
		time.Sleep(10 * time.Millisecond)
	}
	_, status2, err2 := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(ticket)), "", []string{RelayWSSubprotocol}, nil)
	if err2 == nil || status2 != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 on waiter cap exceeded, got status=%d err=%v", status2, err2)
	}
}

func TestConcurrentHousekeepPingAndWarmActivation(t *testing.T) {
	srv, err := StartServer(Config{
		Host:              "127.0.0.1",
		Port:              0,
		BaseWarmPool:      4,
		MaxWarmPool:       8,
		HousekeepInterval: 5 * time.Millisecond,
		HeartbeatInterval: 5 * time.Millisecond,
		IdleShrinkAfter:   10 * time.Second,
		RequireTicket:     true,
		STUNHost:          "",
		STUNPort:          0,
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	defer srv.Stop(context.Background())

	baseWS := fmt.Sprintf("ws://127.0.0.1:%d", srv.Port())
	hostID := newTestHostIdentity(t)
	ctrlConn, capKey, _ := registerTestHost(t, baseWS, "", hostID)
	defer ctrlConn.Close()
	go func() {
		for {
			_, _, err := wsutil.ReadServerData(ctrlConn)
			if err != nil {
				return
			}
		}
	}()

	ticket := mintTestGrantTicket(capKey, hostID.fp, "grant_race")
	payload := bytes.Repeat([]byte("R"), 64*1024)

	for iter := 0; iter < 15; iter++ {
		poolConn, _, _, err := openTestPool(t, baseWS, "", capKey, hostID.fp, "")
		if err != nil {
			t.Fatalf("iter %d openPool: %v", iter, err)
		}
		// Let housekeeping ping race right alongside activation
		time.Sleep(6 * time.Millisecond)

		var hostDone sync.WaitGroup
		hostDone.Add(1)
		go func(pc net.Conn) {
			defer hostDone.Done()
			defer pc.Close()
			for {
				data, op, err := wsutil.ReadServerData(pc)
				if err != nil {
					return
				}
				if op == ws.OpText && bytes.Contains(data, []byte(`"activate"`)) {
					break
				}
			}
			data, op, err := wsutil.ReadServerData(pc)
			if err == nil && op == ws.OpBinary {
				_ = wsutil.WriteClientBinary(pc, data)
			}
		}(poolConn)

		c, _, err := dialWS(t, fmt.Sprintf("%s/v1/stream?target=%s&rt=%s", baseWS, hostID.fp, url.QueryEscape(ticket)), "", []string{RelayWSSubprotocol}, nil)
		if err != nil {
			t.Fatalf("iter %d dial stream: %v", iter, err)
		}
		if err := wsutil.WriteClientBinary(c, payload); err != nil {
			t.Fatalf("iter %d write: %v", iter, err)
		}
		got, op, err := wsutil.ReadServerData(c)
		if err != nil || op != ws.OpBinary || !bytes.Equal(got, payload) {
			t.Fatalf("iter %d corrupted or failed stream under concurrent housekeeping ping: op=%v len=%d err=%v", iter, op, len(got), err)
		}
		_ = c.Close()
		hostDone.Wait()
	}
}

func TestSTUNBindsWildcardWhenHTTPBindsLoopback(t *testing.T) {
	// Pick a free UDP port first, then release and bind via Server
	probeUDP, err := net.ListenUDP("udp", &net.UDPAddr{Port: 0})
	if err != nil {
		t.Fatalf("probe udp port: %v", err)
	}
	freePort := probeUDP.LocalAddr().(*net.UDPAddr).Port
	_ = probeUDP.Close()

	srv, err := StartServer(Config{
		Host:          "127.0.0.1",
		Port:          0,
		STUNHost:      "",
		STUNPort:      freePort,
		RequireTicket: true,
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	defer srv.Stop(context.Background())

	if srv.STUNPort() != freePort {
		t.Fatalf("expected stunPort %d, got %d", freePort, srv.STUNPort())
	}
	if !srv.stunServer.Addr().IP.IsUnspecified() {
		t.Fatalf("expected wildcard STUN bind IP when STUNHost is empty (even with HTTP on 127.0.0.1), got %v", srv.stunServer.Addr().IP)
	}
}


