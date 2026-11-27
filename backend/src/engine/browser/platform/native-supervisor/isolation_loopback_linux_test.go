//go:build linux && (amd64 || arm64)

package supervisor

import (
	"context"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func TestPrivateLoopbackRejectsUnownedScope(t *testing.T) {
	s := &linuxScope{exited: make(chan struct{})}
	if _, err := s.dialOfflineLoopback(80, time.Second); err == nil {
		t.Fatal("unowned network accepted")
	}
	if err := s.enableOfflineLoopback(); err == nil {
		t.Fatal("unowned network configured")
	}
	if _, err := pinOfflineNetworkNamespace(os.Getpid()); err == nil {
		t.Fatal("host network accepted")
	}
	for _, port := range []int{-1, 0, 65536} {
		if _, err := s.dialOfflineLoopback(port, time.Second); err == nil {
			t.Fatal("invalid port accepted")
		}
	}
	if _, err := s.dialOfflineLoopback(80, 6*time.Second); err == nil {
		t.Fatal("invalid timeout accepted")
	}
}

func TestPrivateLoopbackFixtureChild(t *testing.T) {
	if os.Getenv("OPENWA_OFFLINE_FIXTURE") != "1" {
		return
	}
	if os.Geteuid() == 0 {
		t.Fatal("root fixture")
	}
	port := os.Args[len(os.Args)-1]
	var listener net.Listener
	var err error
	deadline := time.Now().Add(5 * time.Second)
	for {
		listener, err = net.Listen("tcp4", "127.0.0.1:"+port)
		if err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal(err)
		}
		time.Sleep(25 * time.Millisecond)
	}
	defer listener.Close()
	if err := os.WriteFile("/work/ready", []byte("ready"), 0600); err != nil {
		t.Fatal(err)
	}
	for {
		conn, err := listener.Accept()
		if err != nil {
			t.Fatal(err)
		}
		_ = conn.SetDeadline(time.Now().Add(time.Second))
		_, _ = io.WriteString(conn, "private")
		_ = conn.Close()
	}
}

// This integration test requires a real isolated cgroup/network test host.
// It never executes uploaded code and never exposes a listening relay on host.
func TestRealLinuxPrivateLoopback(t *testing.T) {
	if os.Getenv("OPENWA_TEST_PRIVATE_LOOPBACK") != "1" {
		t.Skip("requires opt-in delegated cgroup and network namespace host")
	}
	if os.Geteuid() != 0 {
		t.Fatal("root fixture supervisor required")
	}
	uid, e1 := strconv.ParseUint(os.Getenv("OPENWA_TEST_CHILD_UID"), 10, 32)
	gid, e2 := strconv.ParseUint(os.Getenv("OPENWA_TEST_CHILD_GID"), 10, 32)
	if e1 != nil || e2 != nil || uid == 0 || gid == 0 {
		t.Fatal("dedicated UID/GID required")
	}
	// Use a retained root if teardown is uncertain, never t.TempDir for recovery.
	root, err := os.MkdirTemp("/tmp", "openwa-private-network-")
	if err != nil {
		t.Fatal(err)
	}
	retain := false
	defer func() {
		if !retain {
			_ = os.RemoveAll(root)
		}
	}()
	for _, name := range []string{"sandbox", "recovery"} {
		if err := os.Mkdir(filepath.Join(root, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	sandbox := filepath.Join(root, "sandbox")
	if err := os.Chmod(root, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(sandbox, 0755); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sandbox, "fixture"), data, 0555); err != nil {
		t.Fatal(err)
	}
	work := filepath.Join(sandbox, "work")
	if err := os.Mkdir(work, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(work, int(uid), int(gid)); err != nil {
		t.Fatal(err)
	}
	host, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer host.Close()
	hostOnly, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer hostOnly.Close()
	port := host.Addr().(*net.TCPAddr).Port
	budget := ResourceBudget{MaxTasks: 128, MaxMemoryBytes: 256 * 1024 * 1024}
	scope, err := StartOfflineFixture(Config{Budget: &budget, Args: []string{"-test.run=^TestPrivateLoopbackFixtureChild$", "--", strconv.Itoa(port)}, CgroupParent: os.Getenv("OPENWA_TEST_CGROUP_PARENT"), RecoveryRoot: filepath.Join(root, "recovery"), UID: uint32(uid), GID: uint32(gid)}, sandbox)
	if err != nil {
		retain = true
		t.Fatalf("launch failed; recovery root %s: %v", root, err)
	}
	native := scope.(*linuxScope)
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := scope.StopAndVerify(ctx); err != nil {
			retain = true
			t.Errorf("stop uncertain; recovery root %s: %v", root, err)
		}
	}()
	if err := native.enableOfflineLoopback(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(filepath.Join(work, "ready")); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("fixture not ready")
		}
		time.Sleep(25 * time.Millisecond)
	}
	for i := 0; i < 2; i++ {
		conn, err := native.dialOfflineLoopback(port, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(io.LimitReader(conn, 8))
		_ = conn.Close()
		if err != nil || string(b) != "private" {
			t.Fatalf("unexpected private response: %q %v", b, err)
		}
	}
	if conn, err := native.dialOfflineLoopback(hostOnly.Addr().(*net.TCPAddr).Port, time.Second); err == nil {
		conn.Close()
		t.Fatal("host-only listener reachable")
	}
	peer, err := native.openOfflinePrivateRelay(context.Background(), port)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := net.FileConn(peer)
	_ = peer.Close()
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.SetDeadline(time.Now().Add(time.Second))
	b, err := io.ReadAll(io.LimitReader(conn, 8))
	_ = conn.Close()
	if err != nil || string(b) != "private" {
		t.Fatalf("unexpected relayed private response: %q %v", b, err)
	}
	// Host networking must remain usable after repeated namespace switches.
	conn, err = net.DialTimeout("tcp4", hostOnly.Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := scope.StopAndVerify(ctx); err != nil {
		retain = true
		t.Fatalf("stop uncertain; recovery root %s: %v", root, err)
	}
	if _, err := native.dialOfflineLoopback(port, time.Second); err == nil {
		t.Fatal("stopped scope accepted")
	}
}
