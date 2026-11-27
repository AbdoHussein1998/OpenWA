//go:build windows && (amd64 || arm64)

package supervisor

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

func TestJobABI(t *testing.T) {
	if unsafe.Sizeof(basicLimits{}) != 64 || unsafe.Sizeof(extendedLimits{}) != 144 || unsafe.Sizeof(basicAccounting{}) != 48 || unsafe.Sizeof(startupInfoEx{}) != 112 {
		t.Fatal("unexpected Win64 ABI layout")
	}
}
func TestJobFixture(t *testing.T) {
	mode := os.Getenv("OPENWA_JOB_TEST_MODE")
	if mode == "" {
		return
	}
	if mode == "child" {
		time.Sleep(60 * time.Second)
		return
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	child := exec.Command(exe, "-test.run=^TestJobFixture$")
	child.Env = []string{"SystemRoot=" + os.Getenv("SystemRoot"), "OPENWA_JOB_TEST_MODE=child"}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(os.Getenv("OPENWA_JOB_TEST_MARKER"), []byte(strconv.Itoa(child.Process.Pid)), 0600); err != nil {
		t.Fatal(err)
	}
	_ = child.Wait()
}
func TestRealWindowsJobTree(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	marker := filepath.Join(dir, "child.pid")
	s, err := Start(Config{Budget: &ResourceBudget{MaxTasks: 32, MaxMemoryBytes: 512 * 1024 * 1024}, Executable: exe, Dir: dir, Args: []string{"-test.run=^TestJobFixture$"}, Env: []string{"SystemRoot=" + os.Getenv("SystemRoot"), "OPENWA_JOB_TEST_MODE=parent", "OPENWA_JOB_TEST_MARKER=" + marker}})
	if err != nil {
		t.Fatal(err)
	}
	cleanup := func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := s.StopAndVerify(ctx); err != nil {
			t.Error(err)
		}
	}
	t.Cleanup(cleanup)
	var pid uint64
	deadline := time.Now().Add(5 * time.Second)
	for {
		data, err := os.ReadFile(marker)
		if err == nil {
			pid, err = strconv.ParseUint(strings.TrimSpace(string(data)), 10, 32)
			if err == nil && pid > 0 {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("child did not start")
		}
		time.Sleep(25 * time.Millisecond)
	}
	// Keep a real process handle to distinguish termination from PID reuse.
	child, err := syscall.OpenProcess(0x100000, false, uint32(pid))
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.CloseHandle(child)
	cleanup()
	cleanup()
	state, err := syscall.WaitForSingleObject(child, 0)
	if err != nil || state != 0 {
		t.Fatalf("descendant did not terminate: %v %v", state, err)
	}
}
