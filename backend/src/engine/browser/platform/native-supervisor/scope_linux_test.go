package supervisor

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestOrdinaryDirectoryRejected(t *testing.T) {
	if os.Geteuid() == 65534 {
		t.Skip("fixture needs a different child UID")
	}
	s, err := Start(Config{Executable: "/bin/true", Dir: "/", CgroupParent: t.TempDir(), UID: 65534, GID: 65534})
	if s != nil || err == nil || !strings.Contains(err.Error(), "CGROUP_V2_REQUIRED") {
		t.Fatalf("unexpected result: %v %v", s, err)
	}
}
func TestCgroupStatusParsing(t *testing.T) {
	dir := t.TempDir()
	name := filepath.Join(dir, "cgroup.events")
	for _, tc := range []struct {
		value          string
		empty, invalid bool
	}{
		{"populated 0\nfrozen 0\n", true, false}, {"populated 1\n", false, false}, {"frozen 0\n", false, true}, {"populated 0\npopulated 1\n", false, true},
	} {
		if err := os.WriteFile(name, []byte(tc.value), 0600); err != nil {
			t.Fatal(err)
		}
		got, err := cgroupEmpty(dir)
		if got != tc.empty || (err != nil) != tc.invalid {
			t.Fatalf("%q: %v %v", tc.value, got, err)
		}
	}
}

// This integration test requires a real delegated cgroup, root supervisor and a
// dedicated, non-root UID/GID. It must never modify the global cgroup root.
func TestRealCgroupTree(t *testing.T) {
	parent := os.Getenv("OPENWA_TEST_CGROUP_PARENT")
	if parent == "" {
		t.Skip("requires explicitly delegated writable cgroup-v2 parent")
	}
	uid, err := strconv.ParseUint(os.Getenv("OPENWA_TEST_CHILD_UID"), 10, 32)
	if err != nil {
		t.Fatal(err)
	}
	gid, err := strconv.ParseUint(os.Getenv("OPENWA_TEST_CHILD_GID"), 10, 32)
	if err != nil {
		t.Fatal(err)
	}
	// Child starts a process in another session, demonstrating why PGID is not a scope.
	s, err := Start(Config{Budget: &ResourceBudget{MaxTasks: 128, MaxMemoryBytes: 256 * 1024 * 1024}, Executable: "/bin/sh", Args: []string{"-c", "/usr/bin/setsid /bin/sleep 60 & wait"}, Dir: "/", Env: []string{"PATH=/usr/bin:/bin"}, CgroupParent: parent, UID: uint32(uid), GID: uint32(gid)})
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
	native := s.(*linuxScope)
	deadline := time.Now().Add(3 * time.Second)
	for {
		data, err := os.ReadFile(filepath.Join(native.dir, "cgroup.procs"))
		if err != nil {
			t.Fatal(err)
		}
		if len(strings.Fields(string(data))) >= 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("descendant did not join cgroup")
		}
		time.Sleep(25 * time.Millisecond)
	}
	cleanup()
	cleanup()
	select {
	case <-native.exited:
	default:
		t.Fatal("root exit not reaped")
	}
	if _, err := os.Stat(native.dir); !os.IsNotExist(err) {
		t.Fatal("scope retained after verified stop")
	}
}
