//go:build linux

package relay

import (
	"bytes"
	"errors"
	"syscall"
	"unsafe"
)

const linuxTCPCongestion = 13 // TCP_CONGESTION on Linux

// SocketControl configures per-socket TCP_NODELAY and best-effort TCP_CONGESTION=bbr
// without modifying host-wide sysctl parameters.
func SocketControl(_ string, _ string, c syscall.RawConn) error {
	_ = c.Control(func(fd uintptr) {
		_ = syscall.SetsockoptInt(int(fd), syscall.IPPROTO_TCP, syscall.TCP_NODELAY, 1)
		_ = syscall.SetsockoptString(int(fd), syscall.IPPROTO_TCP, linuxTCPCongestion, "bbr")
	})
	return nil
}

func getsockoptString(fd int, level int, opt int) (string, error) {
	var buf [32]byte
	optLen := uint32(len(buf))
	_, _, errno := syscall.Syscall6(
		syscall.SYS_GETSOCKOPT,
		uintptr(fd),
		uintptr(level),
		uintptr(opt),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(unsafe.Pointer(&optLen)),
		0,
	)
	if errno != 0 {
		return "", errno
	}
	n := int(optLen)
	if n > len(buf) {
		n = len(buf)
	}
	raw := buf[:n]
	if idx := bytes.IndexByte(raw, 0); idx >= 0 {
		raw = raw[:idx]
	}
	return string(raw), nil
}

// ProbeBBRSupport tests per-socket TCP_CONGESTION=bbr activation and reads back the
// effective congestion control algorithm from the Linux kernel.
func ProbeBBRSupport() string {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, syscall.IPPROTO_TCP)
	if err != nil {
		fd, err = syscall.Socket(syscall.AF_INET6, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, syscall.IPPROTO_TCP)
		if err != nil {
			return "unknown"
		}
	}
	defer syscall.Close(fd)

	if err := syscall.SetsockoptString(fd, syscall.IPPROTO_TCP, linuxTCPCongestion, "bbr"); err != nil {
		if errors.Is(err, syscall.ENOENT) ||
			errors.Is(err, syscall.EPROTONOSUPPORT) ||
			errors.Is(err, syscall.ENOPROTOOPT) ||
			errors.Is(err, syscall.EPERM) ||
			errors.Is(err, syscall.EACCES) {
			return "unavailable"
		}
		return "unknown"
	}

	got, err := getsockoptString(fd, syscall.IPPROTO_TCP, linuxTCPCongestion)
	if err != nil {
		return "unknown"
	}
	if got == "bbr" {
		return "active"
	}
	return "unavailable"
}
