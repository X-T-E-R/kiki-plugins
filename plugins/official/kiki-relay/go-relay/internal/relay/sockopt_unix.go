//go:build !linux && !windows

package relay

import "syscall"

// SocketControl enables TCP_NODELAY on non-Linux Unix hosts; TCP_CONGESTION=bbr is Linux-only.
func SocketControl(_ string, _ string, c syscall.RawConn) error {
	_ = c.Control(func(fd uintptr) {
		_ = syscall.SetsockoptInt(int(fd), syscall.IPPROTO_TCP, syscall.TCP_NODELAY, 1)
	})
	return nil
}

func ProbeBBRSupport() string {
	return "unknown"
}
