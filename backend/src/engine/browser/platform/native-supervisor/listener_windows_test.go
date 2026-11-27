//go:build windows && (amd64 || arm64)

package supervisor

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func TestWindowsListenerFixture(t *testing.T) {
	if os.Getenv("OPENWA_LISTENER_TEST_CHILD") != "1" {
		return
	}
	l, e := net.Listen("tcp4", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	defer l.Close()
	port := l.Addr().(*net.TCPAddr).Port
	if e = os.WriteFile(os.Getenv("OPENWA_LISTENER_TEST_MARKER"), []byte(strconv.Itoa(port)), 0600); e != nil {
		t.Fatal(e)
	}
	time.Sleep(60 * time.Second)
}
func TestRealWindowsListenerOwnership(t *testing.T) {
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	dir := t.TempDir()
	marker := filepath.Join(dir, "port")
	s, e := Start(Config{Executable: exe, Dir: dir, Args: []string{"-test.run=^TestWindowsListenerFixture$"}, Env: []string{"SystemRoot=" + os.Getenv("SystemRoot"), "OPENWA_LISTENER_TEST_CHILD=1", "OPENWA_LISTENER_TEST_MARKER=" + marker}})
	if e != nil {
		t.Fatal(e)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if e := s.StopAndVerify(ctx); e != nil {
			t.Error(e)
		}
	}()
	deadline := time.Now().Add(5 * time.Second)
	var port uint64
	for {
		b, e := os.ReadFile(marker)
		if e == nil {
			port, e = strconv.ParseUint(string(b), 10, 16)
			if e == nil && port > 0 {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("fixture listener not ready")
		}
		time.Sleep(25 * time.Millisecond)
	}
	if e = AssertWindowsFixtureListener(s, uint16(port)); e != nil {
		t.Fatal(e)
	}
	foreign, e := net.Listen("tcp4", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	defer foreign.Close()
	if e = AssertWindowsFixtureListener(s, uint16(foreign.Addr().(*net.TCPAddr).Port)); e == nil {
		t.Fatal("foreign listener accepted")
	}
	// Cancellation must fence the scope without losing its handles. The deferred
	// retry must still terminate and verify the job with a fresh context.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := s.StopAndVerify(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancelled stop, got %v", err)
	}
	if err := AssertWindowsFixtureListener(s, uint16(port)); err == nil || err.Error() != "SUPERVISOR_JOB_SCOPE_STOPPED" {
		t.Fatalf("stopping scope admitted listener: %v", err)
	}

}
