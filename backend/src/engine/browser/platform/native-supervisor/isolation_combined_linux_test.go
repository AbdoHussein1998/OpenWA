//go:build linux && (amd64 || arm64)

package supervisor

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Opt-in development-only test of composition: atomically join a budgeted
// cgroup, drop identity, apply the native pre-exec policy, and exec the same
// trusted static fixture. This neither launches plugins nor certifies networking.
func TestRealLinuxCombinedPolicy(t *testing.T) {
	const testArg = "-test.run=^TestRealLinuxCombinedPolicy$"
	mode, root := os.Getenv("OPENWA_COMBINED_MODE"), os.Getenv("OPENWA_COMBINED_ROOT")
	if mode == "launch" {
		exe := filepath.Join(root, "read", "fixture")
		t.Fatal(execWithFilesystemPolicy(filesystemPolicy{[]string{filepath.Join(root, "read")}, filepath.Join(root, "work")}, exe, []string{exe, testArg}, []string{"OPENWA_COMBINED_MODE=child", "OPENWA_COMBINED_ROOT=" + root}))
	}
	if mode == "child" {
		if os.Geteuid() == 0 || os.Getegid() == 0 {
			t.Fatal("identity not dropped")
		}
		if got, _, e := syscall.Syscall6(syscall.SYS_PRCTL, 39, 0, 0, 0, 0, 0); e != 0 || got != 1 {
			t.Fatal("no_new_privs not inherited")
		}
		if _, e := os.ReadFile(filepath.Join(root, "secret")); !os.IsPermission(e) {
			t.Fatalf("outside read not denied: %v", e)
		}
		if b, e := os.ReadFile(filepath.Join(root, "read", "data")); e != nil || string(b) != "allowed" {
			t.Fatalf("allowed read failed: %v", e)
		}
		if e := os.WriteFile(filepath.Join(root, "work", "proof"), []byte("ok"), 0600); e != nil {
			t.Fatal(e)
		}
		time.Sleep(30 * time.Second)
		return
	}
	if os.Getenv("OPENWA_TEST_COMBINED_ISOLATION") != "1" {
		t.Skip("requires dedicated host, delegated cgroup and static test executable")
	}
	if os.Geteuid() != 0 {
		t.Fatal("root test supervisor required")
	}
	if _, err := landlockABI(); err != nil {
		t.Fatal(err)
	}
	uid, e1 := strconv.ParseUint(os.Getenv("OPENWA_TEST_CHILD_UID"), 10, 32)
	gid, e2 := strconv.ParseUint(os.Getenv("OPENWA_TEST_CHILD_GID"), 10, 32)
	if e1 != nil || e2 != nil || uid == 0 || gid == 0 {
		t.Fatal("dedicated child identity required")
	}
	// Avoid private intermediate test directories that deny traversal by child UID.
	root, err := os.MkdirTemp("/tmp", "openwa-combined-")
	if err != nil {
		t.Fatal(err)
	}
	retain := false
	defer func() {
		if !retain {
			_ = os.RemoveAll(root)
		}
	}()
	if err = os.Chmod(root, 0755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"read", "work", "recovery"} {
		if err = os.Mkdir(filepath.Join(root, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err = os.Chmod(filepath.Join(root, "read"), 0755); err != nil {
		t.Fatal(err)
	}
	if err = os.Chown(filepath.Join(root, "work"), int(uid), int(gid)); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	fixture := filepath.Join(root, "read", "fixture")
	for name, data := range map[string][]byte{"read/fixture": b, "read/data": []byte("allowed"), "secret": []byte("sentinel")} {
		if err = os.WriteFile(filepath.Join(root, name), data, 0555); err != nil {
			t.Fatal(err)
		}
	}
	budget := ResourceBudget{MaxTasks: 128, MaxMemoryBytes: 256 * 1024 * 1024}
	scope, err := Start(Config{Budget: &budget, Executable: fixture, Dir: filepath.Join(root, "work"), Args: []string{testArg}, Env: []string{"OPENWA_COMBINED_MODE=launch", "OPENWA_COMBINED_ROOT=" + root}, CgroupParent: os.Getenv("OPENWA_TEST_CGROUP_PARENT"), RecoveryRoot: filepath.Join(root, "recovery"), UID: uint32(uid), GID: uint32(gid)})
	if err != nil {
		retain = true
		t.Fatalf("combined launch failed; preserve recovery directory %s: %v", root, err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if e := scope.StopAndVerify(ctx); e != nil {
			retain = true
			t.Errorf("combined stop uncertain; recovery directory %s: %v", root, e)
		}
	}()
	native := scope.(*linuxScope)
	for name, expected := range map[string]string{"pids.max": "128", "memory.max": "268435456"} {
		got, e := os.ReadFile(filepath.Join(native.dir, name))
		if e != nil || strings.TrimSpace(string(got)) != expected {
			t.Fatalf("budget readback %s: %v", name, e)
		}
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if got, e := os.ReadFile(filepath.Join(root, "work", "proof")); e == nil && string(got) == "ok" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("combined child did not produce proof")
		}
		time.Sleep(25 * time.Millisecond)
	}
	members, e := os.ReadFile(filepath.Join(native.dir, "cgroup.procs"))
	if e != nil {
		t.Fatal(e)
	}
	found := false
	for _, pid := range strings.Fields(string(members)) {
		if pid == strconv.Itoa(scope.RootPID()) {
			found = true
		}
	}
	if !found {
		t.Fatal("child not in owned scope")
	}
	if got, e := os.ReadFile(filepath.Join(root, "secret")); e != nil || string(got) != "sentinel" {
		t.Fatal("outside sentinel changed")
	}
}
