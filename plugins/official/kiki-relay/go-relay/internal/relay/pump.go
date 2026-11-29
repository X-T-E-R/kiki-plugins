package relay

import (
	"bufio"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"sync"
	"time"

	"github.com/gobwas/ws"
)

const (
	CopyBufferBytes     = 32 * 1024       // 32 KiB pooled copy buffer
	MaxStreamFrameBytes = 4 * 1024 * 1024 // 4 MiB hard max WS frame payload
	MaxControlPayload   = 125
)

var copyBufPool = sync.Pool{
	New: func() any {
		buf := make([]byte, CopyBufferBytes)
		return &buf
	},
}

// prefixedConn replays any bytes buffered during HTTP/WS handshake before delegating to net.Conn.
type prefixedConn struct {
	net.Conn
	prefix []byte
}

func wrapBufferedConn(conn net.Conn, br *bufio.Reader) net.Conn {
	if br == nil {
		return conn
	}
	n := br.Buffered()
	if n <= 0 {
		return conn
	}
	buf := make([]byte, n)
	readN, _ := io.ReadFull(br, buf)
	if readN <= 0 {
		return conn
	}
	return &prefixedConn{Conn: conn, prefix: buf[:readN]}
}

func (c *prefixedConn) Read(p []byte) (int, error) {
	if len(c.prefix) > 0 {
		n := copy(p, c.prefix)
		c.prefix = c.prefix[n:]
		if len(c.prefix) == 0 {
			c.prefix = nil
		}
		return n, nil
	}
	return c.Conn.Read(p)
}

func randomMaskKey() [4]byte {
	var key [4]byte
	_, _ = rand.Read(key[:])
	return key
}

func writeWSClose(conn net.Conn, mu *sync.Mutex, role ws.State, code ws.StatusCode, reason string) {
	if len(reason) > 120 {
		reason = reason[:120]
	}
	payload := make([]byte, 2+len(reason))
	binary.BigEndian.PutUint16(payload[:2], uint16(code))
	copy(payload[2:], reason)

	hdr := ws.Header{
		Fin:    true,
		OpCode: ws.OpClose,
		Length: int64(len(payload)),
	}
	if role == ws.StateClientSide {
		hdr.Masked = true
		hdr.Mask = randomMaskKey()
		ws.Cipher(payload, hdr.Mask, 0)
	}
	mu.Lock()
	_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
	_ = ws.WriteHeader(conn, hdr)
	_, _ = conn.Write(payload)
	_ = conn.SetWriteDeadline(time.Time{})
	mu.Unlock()
}

func writeWSControlFrameLocked(conn net.Conn, role ws.State, op ws.OpCode, payload []byte, deadline time.Duration) error {
	var out []byte
	if len(payload) > 0 {
		out = make([]byte, len(payload))
		copy(out, payload)
	}
	hdr := ws.Header{
		Fin:    true,
		OpCode: op,
		Length: int64(len(out)),
	}
	if role == ws.StateClientSide {
		hdr.Masked = true
		hdr.Mask = randomMaskKey()
		ws.Cipher(out, hdr.Mask, 0)
	}
	if deadline > 0 {
		_ = conn.SetWriteDeadline(time.Now().Add(deadline))
		defer func() { _ = conn.SetWriteDeadline(time.Time{}) }()
	}
	if err := ws.WriteHeader(conn, hdr); err != nil {
		return err
	}
	if len(out) > 0 {
		if _, err := conn.Write(out); err != nil {
			return err
		}
	}
	return nil
}

func writeWSControlFrame(conn net.Conn, mu *sync.Mutex, role ws.State, op ws.OpCode, payload []byte) error {
	mu.Lock()
	defer mu.Unlock()
	return writeWSControlFrameLocked(conn, role, op, payload, 0)
}

func writeWSTextFrameLocked(conn net.Conn, role ws.State, payload []byte, deadline time.Duration) error {
	hdr := ws.Header{
		Fin:    true,
		OpCode: ws.OpText,
		Length: int64(len(payload)),
	}
	out := payload
	if role == ws.StateClientSide {
		hdr.Masked = true
		hdr.Mask = randomMaskKey()
		out = make([]byte, len(payload))
		copy(out, payload)
		ws.Cipher(out, hdr.Mask, 0)
	}
	if deadline > 0 {
		_ = conn.SetWriteDeadline(time.Now().Add(deadline))
		defer func() { _ = conn.SetWriteDeadline(time.Time{}) }()
	}
	if err := ws.WriteHeader(conn, hdr); err != nil {
		return err
	}
	if len(out) > 0 {
		if _, err := conn.Write(out); err != nil {
			return err
		}
	}
	return nil
}

func writeWSTextFrame(conn net.Conn, mu *sync.Mutex, role ws.State, payload []byte) error {
	mu.Lock()
	defer mu.Unlock()
	return writeWSTextFrameLocked(conn, role, payload, 0)
}

// PumpWebSockets performs zero-timer event-driven bidirectional binary WebSocket frame forwarding.
// Backpressure is enforced naturally by blocking writes pausing reads on the peer socket,
// using pooled 32 KiB buffers acquired only while streaming frame payload bytes.
func PumpWebSockets(a net.Conn, aRole ws.State, b net.Conn, bRole ws.State) (int64, int64) {
	var aMu, bMu sync.Mutex
	var closeOnce sync.Once
	teardown := func() {
		closeOnce.Do(func() {
			_ = a.Close()
			_ = b.Close()
		})
	}

	var bytesAB, bytesBA int64
	var wg sync.WaitGroup
	wg.Add(2)

	go func() {
		defer wg.Done()
		defer teardown()
		bytesAB = pumpOneWay(a, &aMu, aRole, b, &bMu, bRole)
	}()
	go func() {
		defer wg.Done()
		defer teardown()
		bytesBA = pumpOneWay(b, &bMu, bRole, a, &aMu, aRole)
	}()

	wg.Wait()
	return bytesAB, bytesBA
}

func pumpOneWay(
	src net.Conn,
	srcMu *sync.Mutex,
	srcRole ws.State,
	dst net.Conn,
	dstMu *sync.Mutex,
	dstRole ws.State,
) int64 {
	var total int64
	for {
		hdr, err := ws.ReadHeader(src)
		if err != nil {
			return total
		}
		// RFC 6455 §5.1: server must reject unmasked client frames.
		if srcRole == ws.StateServerSide && !hdr.Masked {
			writeWSClose(src, srcMu, srcRole, ws.StatusProtocolError, "unmasked frame")
			return total
		}
		if hdr.OpCode.IsControl() {
			if hdr.Length > MaxControlPayload {
				writeWSClose(src, srcMu, srcRole, ws.StatusProtocolError, "control frame too large")
				return total
			}
			var ctrl []byte
			if hdr.Length > 0 {
				ctrl = make([]byte, hdr.Length)
				if _, err := io.ReadFull(src, ctrl); err != nil {
					return total
				}
				if hdr.Masked {
					ws.Cipher(ctrl, hdr.Mask, 0)
				}
			}
			switch hdr.OpCode {
			case ws.OpPing:
				if err := writeWSControlFrame(src, srcMu, srcRole, ws.OpPong, ctrl); err != nil {
					return total
				}
			case ws.OpPong:
				// No-op keepalive acknowledgment.
			case ws.OpClose:
				code := ws.StatusNormalClosure
				reason := ""
				if len(ctrl) >= 2 {
					code = ws.StatusCode(binary.BigEndian.Uint16(ctrl[:2]))
					reason = string(ctrl[2:])
				}
				writeWSClose(dst, dstMu, dstRole, code, reason)
				return total
			default:
				return total
			}
			continue
		}

		if hdr.OpCode == ws.OpText {
			writeWSClose(src, srcMu, srcRole, ws.StatusUnsupportedData, "binary required")
			writeWSClose(dst, dstMu, dstRole, ws.StatusUnsupportedData, "binary required")
			return total
		}
		if hdr.OpCode != ws.OpBinary && hdr.OpCode != ws.OpContinuation {
			writeWSClose(src, srcMu, srcRole, ws.StatusUnsupportedData, "unsupported opcode")
			return total
		}
		if hdr.Length < 0 || hdr.Length > MaxStreamFrameBytes {
			writeWSClose(src, srcMu, srcRole, ws.StatusMessageTooBig, "frame exceeds 4 MiB")
			writeWSClose(dst, dstMu, dstRole, ws.StatusMessageTooBig, "frame exceeds 4 MiB")
			return total
		}

		if err := forwardDataFrame(src, hdr, dst, dstMu, dstRole); err != nil {
			return total
		}
		total += hdr.Length
	}
}

func forwardDataFrame(
	src net.Conn,
	hdr ws.Header,
	dst net.Conn,
	dstMu *sync.Mutex,
	dstRole ws.State,
) error {
	outHdr := ws.Header{
		Fin:    hdr.Fin,
		OpCode: hdr.OpCode,
		Length: hdr.Length,
	}
	if dstRole == ws.StateClientSide {
		outHdr.Masked = true
		outHdr.Mask = randomMaskKey()
	}

	dstMu.Lock()
	defer dstMu.Unlock()

	if err := ws.WriteHeader(dst, outHdr); err != nil {
		return err
	}
	if hdr.Length == 0 {
		return nil
	}

	bufPtr := copyBufPool.Get().(*[]byte)
	defer copyBufPool.Put(bufPtr)
	buf := *bufPtr

	var offset int
	remaining := hdr.Length
	for remaining > 0 {
		chunkSize := int64(len(buf))
		if remaining < chunkSize {
			chunkSize = remaining
		}
		n, err := io.ReadFull(src, buf[:chunkSize])
		if err != nil {
			return err
		}
		chunk := buf[:n]
		if hdr.Masked {
			ws.Cipher(chunk, hdr.Mask, offset)
		}
		if outHdr.Masked {
			ws.Cipher(chunk, outHdr.Mask, offset)
		}
		if _, err := dst.Write(chunk); err != nil {
			return err
		}
		offset += n
		remaining -= int64(n)
	}
	return nil
}

// readTextControlMessage reads a single bounded text/control message from a control or pre-activate WS connection.
// Responds automatically to Ping frames and returns io.EOF on Close frames.
func readTextControlMessage(conn net.Conn, mu *sync.Mutex, role ws.State, maxBytes int64) ([]byte, error) {
	for {
		hdr, err := ws.ReadHeader(conn)
		if err != nil {
			return nil, err
		}
		if role == ws.StateServerSide && !hdr.Masked {
			writeWSClose(conn, mu, role, ws.StatusProtocolError, "unmasked frame")
			return nil, errors.New("unmasked frame")
		}
		if hdr.OpCode.IsControl() {
			if hdr.Length > MaxControlPayload {
				return nil, errors.New("control payload too large")
			}
			var ctrl []byte
			if hdr.Length > 0 {
				ctrl = make([]byte, hdr.Length)
				if _, err := io.ReadFull(conn, ctrl); err != nil {
					return nil, err
				}
				if hdr.Masked {
					ws.Cipher(ctrl, hdr.Mask, 0)
				}
			}
			switch hdr.OpCode {
			case ws.OpPing:
				_ = writeWSControlFrame(conn, mu, role, ws.OpPong, ctrl)
				continue
			case ws.OpPong:
				continue
			case ws.OpClose:
				return nil, io.EOF
			default:
				return nil, io.EOF
			}
		}
		if hdr.OpCode != ws.OpText {
			writeWSClose(conn, mu, role, ws.StatusUnsupportedData, "text required")
			return nil, errors.New("text required")
		}
		if !hdr.Fin {
			writeWSClose(conn, mu, role, ws.StatusPolicyViolation, "fragmented control unsupported")
			return nil, errors.New("fragmented control message")
		}
		if hdr.Length < 0 || hdr.Length > maxBytes {
			writeWSClose(conn, mu, role, ws.StatusMessageTooBig, "control message too large")
			return nil, errors.New("control message too large")
		}
		payload := make([]byte, hdr.Length)
		if hdr.Length > 0 {
			if _, err := io.ReadFull(conn, payload); err != nil {
				return nil, err
			}
			if hdr.Masked {
				ws.Cipher(payload, hdr.Mask, 0)
			}
		}
		return payload, nil
	}
}
