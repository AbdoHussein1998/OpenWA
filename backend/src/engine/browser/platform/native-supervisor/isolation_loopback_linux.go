//go:build linux && (amd64 || arm64)

package supervisor

import (
	"errors"
	"net"
	"os"
	"runtime"
	"syscall"
	"time"
	"unsafe"
)

// Test-only transport foundation. Never accepts a namespace path, PID,
// arbitrary address or manifest data. No production caller is authorized.
// Socket creation happens in the pinned namespace, not the host namespace.
// The original thread namespace is restored before returning any descriptor.
// Caller holds s.mu until the socket has been configured or connected.
func (s *linuxScope) offlineLoopbackSocket(enable bool) (int, error) {
	if s.stopping || s.stopped || s.networkNamespace == nil {
		return -1, errors.New("SUPERVISOR_PRIVATE_NETWORK_UNAVAILABLE")
	}
	select {
	case <-s.exited:
		return -1, errors.New("SUPERVISOR_PRIVATE_NETWORK_UNAVAILABLE")
	default:
	}
	type result struct {
		fd  int
		err error
	}
	done := make(chan result, 1)
	go func() {
		runtime.LockOSThread()
		host, err := os.Open("/proc/thread-self/ns/net")
		if err != nil {
			runtime.UnlockOSThread()
			done <- result{-1, errors.New("SUPERVISOR_NETWORK_NAMESPACE_OPEN_FAILED")}
			return
		}
		defer host.Close()
		if err = enterNetworkNamespace(int(s.networkNamespace.Fd())); err != nil {
			runtime.UnlockOSThread()
			done <- result{-1, err}
			return
		}
		fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, syscall.IPPROTO_TCP)
		if err == nil && enable {
			err = enableFixtureLoopback(fd)
		}
		if restore := enterNetworkNamespace(int(host.Fd())); restore != nil {
			if fd >= 0 {
				_ = syscall.Close(fd)
			}
			// Exiting a locked goroutine without unlocking terminates its OS thread.
			// Never return a socket or reuse a thread whose restoration failed.
			done <- result{-1, errors.New("SUPERVISOR_NETWORK_NAMESPACE_RESTORE_FAILED")}
			return
		}
		runtime.UnlockOSThread()
		if err != nil {
			if fd >= 0 {
				_ = syscall.Close(fd)
			}
			done <- result{-1, errors.New("SUPERVISOR_PRIVATE_LOOPBACK_FAILED")}
			return
		}
		done <- result{fd, nil}
	}()
	r := <-done
	return r.fd, r.err
}

func enterNetworkNamespace(fd int) error {
	nr := uintptr(308) // setns on amd64
	if runtime.GOARCH == "arm64" {
		nr = 268
	}
	_, _, e := syscall.RawSyscall(nr, uintptr(fd), uintptr(syscall.CLONE_NEWNET), 0)
	if e != 0 {
		return errors.New("SUPERVISOR_NETWORK_NAMESPACE_ENTER_FAILED")
	}
	return nil
}

func enableFixtureLoopback(fd int) error {
	// Linux ifreq is 40 bytes on the supported 64-bit architectures. The
	// flags member begins after IFNAMSIZ (16); the rest is zeroed padding.
	var req struct {
		name  [16]byte
		flags uint16
		pad   [22]byte
	}
	copy(req.name[:], "lo")
	_, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.SIOCGIFFLAGS, uintptr(unsafe.Pointer(&req)))
	if e != 0 {
		return e
	}
	req.flags |= syscall.IFF_UP
	_, _, e = syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.SIOCSIFFLAGS, uintptr(unsafe.Pointer(&req)))
	if e != 0 {
		return e
	}
	return nil
}

func (s *linuxScope) enableOfflineLoopback() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	fd, err := s.offlineLoopbackSocket(true)
	if err == nil {
		_ = syscall.Close(fd)
	}
	return err
}

// The kernel retains the socket's originating network namespace after the
// calling thread returns to the host. No host TCP listener can satisfy this
// connect. This is NOT yet a WebSocket relay, production egress policy or a
// certificate that the listener belongs to a particular browser executable.
func (s *linuxScope) dialOfflineLoopback(port int, timeout time.Duration) (net.Conn, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dialOfflineLoopbackLocked(port, timeout)
}

func (s *linuxScope) dialOfflineLoopbackLocked(port int, timeout time.Duration) (net.Conn, error) {
	if port < 1 || port > 65535 || timeout < time.Millisecond || timeout > 5*time.Second {
		return nil, errors.New("SUPERVISOR_PRIVATE_LOOPBACK_ARGUMENT_INVALID")
	}
	fd, err := s.offlineLoopbackSocket(false)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), "private-loopback")
	defer file.Close()
	tv := syscall.NsecToTimeval(timeout.Nanoseconds())
	if err = syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_SNDTIMEO, &tv); err != nil {
		return nil, err
	}
	if err = syscall.Connect(fd, &syscall.SockaddrInet4{Port: port, Addr: [4]byte{127, 0, 0, 1}}); err != nil {
		return nil, errors.New("SUPERVISOR_PRIVATE_LOOPBACK_CONNECT_FAILED")
	}
	conn, err := net.FileConn(file)
	if err != nil {
		return nil, err
	}
	if err = conn.SetDeadline(time.Now().Add(timeout)); err != nil {
		conn.Close()
		return nil, err
	}
	return conn, nil
}
