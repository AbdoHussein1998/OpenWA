//go:build linux && (amd64 || arm64)

package supervisor

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"sync"
	"syscall"
	"time"
)

// privateStreamRelay owns both connections. It forwards opaque bytes (including
// HTTP upgrade and WebSocket frames), not CDP messages. EOF, a transport error,
// cancellation or root exit closes BOTH connections. No listening socket,
// pathname, token URL, or externally discoverable relay endpoint is created.
// This is NOT proof of listener identity or successful process termination.
type privateStreamRelay struct {
	client, upstream net.Conn
	once             sync.Once
	done             chan struct{}
}

func (r *privateStreamRelay) close() {
	r.once.Do(func() {
		_ = r.client.Close()
		_ = r.upstream.Close()
	})
}

func (r *privateStreamRelay) stop() {
	r.close()
	<-r.done
}

// The caller owns the returned descriptor and must close it after transferring
// it to the trusted consumer. CLOEXEC prevents accidental descriptor inheritance.
// The connected stream is a possession-based capability; never pass it to a
// browser, plugin, or untrusted subprocess. No handshake bytes are logged.
func newPrivateStreamRelay(ctx context.Context, upstream net.Conn, rootExited <-chan struct{}) (*os.File, *privateStreamRelay, error) {
	if upstream == nil {
		return nil, nil, errors.New("SUPERVISOR_PRIVATE_RELAY_UPSTREAM_REQUIRED")
	}
	failed := true
	defer func() {
		if failed {
			_ = upstream.Close()
		}
	}()
	if ctx == nil || rootExited == nil || ctx.Err() != nil {
		return nil, nil, errors.New("SUPERVISOR_PRIVATE_RELAY_CANCELLED")
	}
	select {
	case <-rootExited:
		return nil, nil, errors.New("SUPERVISOR_PRIVATE_RELAY_SCOPE_EXITED")
	default:
	}
	// The namespace dialer sets a short deadline for connection establishment.
	// WebSocket connections are long-lived; lifetime is controlled by the owner.
	if err := upstream.SetDeadline(time.Time{}); err != nil {
		return nil, nil, errors.New("SUPERVISOR_PRIVATE_RELAY_DEADLINE_FAILED")
	}
	fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, nil, errors.New("SUPERVISOR_PRIVATE_RELAY_SOCKET_FAILED")
	}
	local := os.NewFile(uintptr(fds[0]), "supervisor-relay")
	peer := os.NewFile(uintptr(fds[1]), "supervisor-relay-peer")
	client, err := net.FileConn(local) // duplicate; Go owns the duplicate
	_ = local.Close()
	if err != nil {
		_ = peer.Close()
		return nil, nil, errors.New("SUPERVISOR_PRIVATE_RELAY_SOCKET_FAILED")
	}
	r := &privateStreamRelay{client: client, upstream: upstream, done: make(chan struct{})}
	var copies sync.WaitGroup
	copies.Add(2)
	pump := func(dst, src net.Conn) {
		defer copies.Done()
		defer r.close()
		// Explicit bounded buffers; no message accumulation or per-frame parsing.
		_, _ = io.CopyBuffer(dst, src, make([]byte, 32*1024))
	}
	go pump(r.client, r.upstream)
	go pump(r.upstream, r.client)
	go func() {
		copies.Wait()
		close(r.done)
	}()
	go func() {
		select {
		case <-ctx.Done():
			r.close()
		case <-rootExited:
			r.close()
		case <-r.done:
		}
	}()
	failed = false
	return peer, r, nil
}

// openOfflinePrivateRelay is deliberately confined to the trusted offline
// fixture path. Only an already-owned pinned namespace can supply an upstream
// connection. The port is selected by the trusted test caller. No manifest or
// HTTP input reaches this method. At most one active relay per scope.
func (s *linuxScope) openOfflinePrivateRelay(ctx context.Context, port int) (*os.File, error) {
	if ctx == nil || ctx.Err() != nil {
		return nil, errors.New("SUPERVISOR_PRIVATE_RELAY_CANCELLED")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopping || s.stopped || s.networkNamespace == nil {
		return nil, errors.New("SUPERVISOR_PRIVATE_NETWORK_UNAVAILABLE")
	}
	if s.relay != nil {
		select {
		case <-s.relay.done:
			s.relay = nil
		default:
			return nil, errors.New("SUPERVISOR_PRIVATE_RELAY_BUSY")
		}
	}
	upstream, err := s.dialOfflineLoopbackLocked(port, 5*time.Second)
	if err != nil {
		return nil, err
	}
	peer, relay, err := newPrivateStreamRelay(ctx, upstream, s.exited)
	if err != nil {
		return nil, err
	}
	s.relay = relay
	return peer, nil
}
