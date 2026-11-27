//go:build linux && (amd64 || arm64)

package supervisor

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func waitRelay(t *testing.T, r *privateStreamRelay) {
	t.Helper()
	select {
	case <-r.done:
	case <-time.After(2 * time.Second):
		t.Fatal("relay did not stop")
	}
}

func TestPrivateRelayUpgradeAndBidirectionalFrames(t *testing.T) {
	upstream, browser := net.Pipe()
	defer browser.Close()
	_ = browser.SetDeadline(time.Now().Add(3 * time.Second))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	peer, relay, err := newPrivateStreamRelay(ctx, upstream, make(chan struct{}))
	if err != nil {
		t.Fatal(err)
	}
	defer relay.stop()
	flags, _, errno := syscall.Syscall(syscall.SYS_FCNTL, peer.Fd(), syscall.F_GETFD, 0)
	if errno != 0 || flags&syscall.FD_CLOEXEC == 0 {
		t.Fatal("peer descriptor is inheritable")
	}
	client, err := net.FileConn(peer)
	_ = peer.Close()
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	_ = client.SetDeadline(time.Now().Add(3 * time.Second))
	// Transport-only synthetic WebSocket exchange. The relay does not parse,
	// terminate or certify a WebSocket handshake; real browser CDP is pending.
	request := "GET /devtools/browser/test HTTP/1.1\r\nHost: 127.0.0.1:9222\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
	response := "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n"
	// Masked client text frame 'hi'; unmasked server text frame 'ok'.
	outgoing := []byte{0x81, 0x82, 1, 2, 3, 4, 'h' ^ 1, 'i' ^ 2}
	incoming := []byte{0x81, 2, 'o', 'k'}
	result := make(chan error, 1)
	go func() {
		reader := bufio.NewReader(browser)
		req, err := http.ReadRequest(reader)
		if err != nil {
			result <- err
			return
		}
		if req.URL.Path != "/devtools/browser/test" || !strings.EqualFold(req.Header.Get("Upgrade"), "websocket") {
			result <- io.ErrUnexpectedEOF
			return
		}
		if _, err := io.WriteString(browser, response); err != nil {
			result <- err
			return
		}
		got := make([]byte, len(outgoing))
		if _, err := io.ReadFull(reader, got); err != nil {
			result <- err
			return
		}
		if string(got) != string(outgoing) {
			result <- io.ErrUnexpectedEOF
			return
		}
		_, err = browser.Write(incoming)
		result <- err
	}()
	if _, err := io.WriteString(client, request); err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(client)
	res, err := http.ReadResponse(reader, &http.Request{Method: "GET"})
	if err != nil || res.StatusCode != 101 {
		t.Fatalf("upgrade failed: %v", err)
	}
	if _, err := client.Write(outgoing); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, len(incoming))
	if _, err := io.ReadFull(reader, got); err != nil || string(got) != string(incoming) {
		t.Fatalf("reply mismatch: %x %v", got, err)
	}
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	_ = client.Close()
	waitRelay(t, relay)
	if _, err := browser.Read(make([]byte, 1)); err == nil {
		t.Fatal("upstream stayed open")
	}
}

func TestPrivateRelayClosesOnOwnerCancellationAndRootExit(t *testing.T) {
	for _, mode := range []string{"cancel", "root-exit", "upstream-close", "stop"} {
		t.Run(mode, func(t *testing.T) {
			upstream, browser := net.Pipe()
			defer browser.Close()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			exited := make(chan struct{})
			peer, relay, err := newPrivateStreamRelay(ctx, upstream, exited)
			if err != nil {
				t.Fatal(err)
			}
			defer relay.stop()
			defer peer.Close()
			client, err := net.FileConn(peer)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			_ = client.SetDeadline(time.Now().Add(time.Second))
			switch mode {
			case "cancel":
				cancel()
			case "root-exit":
				close(exited)
			case "upstream-close":
				browser.Close()
			case "stop":
				relay.stop()
			}
			waitRelay(t, relay)
			if _, err := client.Read(make([]byte, 1)); err != io.EOF {
				t.Fatalf("expected peer EOF, got %v", err)
			}
		})
	}
}

func TestPrivateRelayRejectsUnavailableScope(t *testing.T) {
	s := &linuxScope{exited: make(chan struct{})}
	if _, err := s.openOfflinePrivateRelay(context.Background(), 9222); err == nil {
		t.Fatal("unowned scope accepted")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	upstream, browser := net.Pipe()
	defer browser.Close()
	if _, _, err := newPrivateStreamRelay(ctx, upstream, s.exited); err == nil {
		t.Fatal("cancelled context accepted")
	}
	if _, err := browser.Read(make([]byte, 1)); err != io.EOF {
		t.Fatalf("failed admission leaked upstream: %v", err)
	}
}

// A trusted consumer can inherit the connected peer; the parent must close
// its own copy once Start succeeds. No browser subprocess receives this FD.
func TestPrivateRelayInheritedChild(t *testing.T) {
	if os.Getenv("OPENWA_TEST_PRIVATE_RELAY_CHILD") != "1" {
		return
	}
	peer := os.NewFile(3, "inherited-private-peer")
	if peer == nil {
		t.Fatal("missing descriptor")
	}
	defer peer.Close()
	conn, err := net.FileConn(peer)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(time.Second))
	if _, err := io.WriteString(conn, "request"); err != nil {
		t.Fatal(err)
	}
	data := make([]byte, 5)
	if _, err := io.ReadFull(conn, data); err != nil || string(data) != "reply" {
		t.Fatalf("bad response %q %v", data, err)
	}
}

func TestPrivateRelayTransfersToTrustedChild(t *testing.T) {
	upstream, browser := net.Pipe()
	defer browser.Close()
	_ = browser.SetDeadline(time.Now().Add(3 * time.Second))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	peer, relay, err := newPrivateStreamRelay(ctx, upstream, make(chan struct{}))
	if err != nil {
		t.Fatal(err)
	}
	defer relay.stop()
	defer peer.Close()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestPrivateRelayInheritedChild$")
	cmd.Env = []string{"OPENWA_TEST_PRIVATE_RELAY_CHILD=1"}
	cmd.ExtraFiles = []*os.File{peer}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	_ = peer.Close()
	defer func() {
		if cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	}()
	data := make([]byte, 7)
	if _, err := io.ReadFull(browser, data); err != nil || string(data) != "request" {
		t.Fatalf("bad request %q %v", data, err)
	}
	if _, err := io.WriteString(browser, "reply"); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	waitRelay(t, relay)
}

func TestPrivateRelayBackpressureCancellation(t *testing.T) {
	upstream, browser := net.Pipe()
	defer browser.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	peer, relay, err := newPrivateStreamRelay(ctx, upstream, make(chan struct{}))
	if err != nil {
		t.Fatal(err)
	}
	defer relay.stop()
	client, err := net.FileConn(peer)
	_ = peer.Close()
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	written := make(chan error, 1)
	go func() { _, err := client.Write(make([]byte, 4*1024*1024)); written <- err }()
	// The upstream peer is not reading. Cancellation must unblock both pumps.
	cancel()
	waitRelay(t, relay)
	select {
	case err := <-written:
		if err == nil {
			t.Fatal("unexpected complete write")
		}
	case <-time.After(time.Second):
		t.Fatal("write stayed blocked")
	}
}

func TestPrivateRelayBusyAndUncertainStopFence(t *testing.T) {
	upstream, browser := net.Pipe()
	defer browser.Close()
	exited := make(chan struct{})
	peer, relay, err := newPrivateStreamRelay(context.Background(), upstream, exited)
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	defer relay.stop()
	// Deliberately use a nonexistent scope directory. The fake descriptor is
	// never used for setns: the busy and stopping gates must run first.
	file, err := os.Open("/dev/null")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	s := &linuxScope{dir: filepath.Join(t.TempDir(), "missing"), exited: exited, networkNamespace: file, relay: relay}
	if _, err := s.openOfflinePrivateRelay(context.Background(), 9222); err == nil || err.Error() != "SUPERVISOR_PRIVATE_RELAY_BUSY" {
		t.Fatalf("busy gate failed: %v", err)
	}
	if err := s.StopAndVerify(context.Background()); err == nil {
		t.Fatal("missing cgroup accepted")
	}
	waitRelay(t, relay)
	if _, err := s.openOfflinePrivateRelay(context.Background(), 9222); err == nil || err.Error() != "SUPERVISOR_PRIVATE_NETWORK_UNAVAILABLE" {
		t.Fatalf("stop fence failed: %v", err)
	}
	if !s.stopping || s.stopped {
		t.Fatal("uncertain teardown was marked verified")
	}
}
