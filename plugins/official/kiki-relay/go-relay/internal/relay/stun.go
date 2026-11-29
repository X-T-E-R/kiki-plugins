package relay

import (
	"encoding/binary"
	"errors"
	"net"
	"net/netip"
	"sync"
	"time"
)

const (
	stunMagicCookie     uint32 = 0x2112A442
	stunBindingRequest  uint16 = 0x0001
	stunBindingResponse uint16 = 0x0101
	stunAttrXorMapped   uint16 = 0x0020
	stunAttrSoftware    uint16 = 0x8022
	stunSoftwareVal            = "kiki-relay/2"

	stunDefaultRatePerSec       = 20.0
	stunDefaultBurst            = 20.0
	stunDefaultGlobalRatePerSec = 200.0
	stunDefaultGlobalBurst      = 400.0
	stunMaxBuckets              = 8192
)

type stunTokenBucket struct {
	tokens   float64
	lastSeen time.Time
}

type stunRateLimiter struct {
	mu             sync.Mutex
	rate           float64
	burst          float64
	globalRate     float64
	globalBurst    float64
	globalTokens   float64
	globalLastSeen time.Time
	buckets        map[netip.Addr]*stunTokenBucket
	nowFn          func() time.Time
}

func newSTUNRateLimiter(rate, burst, globalRate, globalBurst float64, nowFn func() time.Time) *stunRateLimiter {
	if rate <= 0 {
		rate = stunDefaultRatePerSec
	}
	if burst <= 0 {
		burst = stunDefaultBurst
	}
	if globalRate <= 0 {
		globalRate = stunDefaultGlobalRatePerSec
		if rate*10 > globalRate {
			globalRate = rate * 10
		}
	}
	if globalBurst <= 0 {
		globalBurst = stunDefaultGlobalBurst
		if burst*10 > globalBurst {
			globalBurst = burst * 10
		}
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn()
	return &stunRateLimiter{
		rate:           rate,
		burst:          burst,
		globalRate:     globalRate,
		globalBurst:    globalBurst,
		globalTokens:   globalBurst,
		globalLastSeen: now,
		buckets:        make(map[netip.Addr]*stunTokenBucket),
		nowFn:          nowFn,
	}
}

func (l *stunRateLimiter) Allow(ip netip.Addr) bool {
	l.mu.Lock()
	defer l.mu.Unlock()

	now := l.nowFn()
	// Refill global bucket first so spoofed-source floods are capped before touching per-IP state.
	if gElapsed := now.Sub(l.globalLastSeen).Seconds(); gElapsed > 0 {
		l.globalTokens += gElapsed * l.globalRate
		if l.globalTokens > l.globalBurst {
			l.globalTokens = l.globalBurst
		}
		l.globalLastSeen = now
	}
	if l.globalTokens < 1.0 {
		return false
	}

	b, ok := l.buckets[ip]
	if !ok {
		if len(l.buckets) >= stunMaxBuckets {
			// Evict only stale entries (>10s idle). Never drop active entries so spoofed IPs
			// cannot reset a victim's or attacker's active rate bucket.
			for k, v := range l.buckets {
				if now.Sub(v.lastSeen) > 10*time.Second {
					delete(l.buckets, k)
				}
			}
			if len(l.buckets) >= stunMaxBuckets {
				return false
			}
		}
		l.globalTokens -= 1.0
		l.buckets[ip] = &stunTokenBucket{
			tokens:   l.burst - 1.0,
			lastSeen: now,
		}
		return true
	}

	elapsed := now.Sub(b.lastSeen).Seconds()
	if elapsed > 0 {
		b.tokens += elapsed * l.rate
		if b.tokens > l.burst {
			b.tokens = l.burst
		}
		b.lastSeen = now
	}
	if b.tokens < 1.0 {
		return false
	}
	l.globalTokens -= 1.0
	b.tokens -= 1.0
	return true
}

// BuildSTUNBindingResponse validates an RFC 5389 Binding Request and builds a
// Binding Success Response containing XOR-MAPPED-ADDRESS and SOFTWARE.
// Returns (nil, false) for non-Binding or malformed packets.
func BuildSTUNBindingResponse(req []byte, remote netip.AddrPort) ([]byte, bool) {
	if len(req) < 20 {
		return nil, false
	}
	// RFC 5389 §6: top two bits must be 00; message type must be Binding Request (0x0001).
	msgType := binary.BigEndian.Uint16(req[0:2])
	if msgType != stunBindingRequest {
		return nil, false
	}
	msgLen := int(binary.BigEndian.Uint16(req[2:4]))
	if msgLen%4 != 0 || 20+msgLen > len(req) {
		return nil, false
	}
	if binary.BigEndian.Uint32(req[4:8]) != stunMagicCookie {
		return nil, false
	}
	txID := req[8:20]

	addr := remote.Addr().Unmap()
	port := remote.Port()
	xPort := port ^ uint16(stunMagicCookie>>16)

	var attrXor []byte
	if addr.Is4() {
		ip4 := addr.As4()
		var magic [4]byte
		binary.BigEndian.PutUint32(magic[:], stunMagicCookie)
		attrXor = make([]byte, 4+8)
		binary.BigEndian.PutUint16(attrXor[0:2], stunAttrXorMapped)
		binary.BigEndian.PutUint16(attrXor[2:4], 8)
		attrXor[4] = 0x00
		attrXor[5] = 0x01 // IPv4
		binary.BigEndian.PutUint16(attrXor[6:8], xPort)
		for i := 0; i < 4; i++ {
			attrXor[8+i] = ip4[i] ^ magic[i]
		}
	} else if addr.Is6() {
		ip6 := addr.As16()
		var mask [16]byte
		binary.BigEndian.PutUint32(mask[0:4], stunMagicCookie)
		copy(mask[4:16], txID)
		attrXor = make([]byte, 4+20)
		binary.BigEndian.PutUint16(attrXor[0:2], stunAttrXorMapped)
		binary.BigEndian.PutUint16(attrXor[2:4], 20)
		attrXor[4] = 0x00
		attrXor[5] = 0x02 // IPv6
		binary.BigEndian.PutUint16(attrXor[6:8], xPort)
		for i := 0; i < 16; i++ {
			attrXor[8+i] = ip6[i] ^ mask[i]
		}
	} else {
		return nil, false
	}

	swLen := len(stunSoftwareVal)
	swPadded := (swLen + 3) &^ 3
	attrSw := make([]byte, 4+swPadded)
	binary.BigEndian.PutUint16(attrSw[0:2], stunAttrSoftware)
	binary.BigEndian.PutUint16(attrSw[2:4], uint16(swLen))
	copy(attrSw[4:], stunSoftwareVal)

	bodyLen := len(attrXor) + len(attrSw)
	resp := make([]byte, 20+bodyLen)
	binary.BigEndian.PutUint16(resp[0:2], stunBindingResponse)
	binary.BigEndian.PutUint16(resp[2:4], uint16(bodyLen))
	binary.BigEndian.PutUint32(resp[4:8], stunMagicCookie)
	copy(resp[8:20], txID)
	copy(resp[20:], attrXor)
	copy(resp[20+len(attrXor):], attrSw)
	return resp, true
}

// STUNServer is a lightweight, rate-limited RFC 5389 UDP STUN Binding responder.
// It performs zero TURN allocation and drops malformed or over-limit packets silently.
type STUNServer struct {
	conn    *net.UDPConn
	limiter *stunRateLimiter
	wg      sync.WaitGroup
}

func StartSTUNServer(listenAddr string, ratePerSec, burst float64) (*STUNServer, error) {
	return StartSTUNServerWithGlobal(listenAddr, ratePerSec, burst, 0, 0)
}

func StartSTUNServerWithGlobal(listenAddr string, ratePerSec, burst, globalRatePerSec, globalBurst float64) (*STUNServer, error) {
	udpAddr, err := net.ResolveUDPAddr("udp", listenAddr)
	if err != nil {
		return nil, err
	}
	conn, err := net.ListenUDP("udp", udpAddr)
	if err != nil {
		return nil, err
	}
	s := &STUNServer{
		conn:    conn,
		limiter: newSTUNRateLimiter(ratePerSec, burst, globalRatePerSec, globalBurst, nil),
	}
	s.wg.Add(1)
	go s.serve()
	return s, nil
}

func (s *STUNServer) Addr() *net.UDPAddr {
	addr, _ := s.conn.LocalAddr().(*net.UDPAddr)
	return addr
}

func (s *STUNServer) Port() int {
	if a := s.Addr(); a != nil {
		return a.Port
	}
	return 0
}

func (s *STUNServer) Close() error {
	err := s.conn.Close()
	s.wg.Wait()
	return err
}

func (s *STUNServer) serve() {
	defer s.wg.Done()
	buf := make([]byte, 1500)
	for {
		n, remote, err := s.conn.ReadFromUDPAddrPort(buf)
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			continue
		}
		if !s.limiter.Allow(remote.Addr().Unmap()) {
			continue
		}
		resp, ok := BuildSTUNBindingResponse(buf[:n], remote)
		if !ok {
			continue
		}
		_, _ = s.conn.WriteToUDPAddrPort(resp, remote)
	}
}
