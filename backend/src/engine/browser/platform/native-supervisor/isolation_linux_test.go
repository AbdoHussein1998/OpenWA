package supervisor

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func fixtureRoot(t *testing.T, uid, gid uint32) string {
	t.Helper()
	root := t.TempDir()
	if err := os.Chmod(root, 0755); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	bytes, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "fixture"), bytes, 0555); err != nil {
		t.Fatal(err)
	}
	work := filepath.Join(root, "work")
	if err := os.Mkdir(work, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(work, int(uid), int(gid)); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestOfflineFixtureRootValidation(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("requires root to provision test root")
	}
	root := fixtureRoot(t, 65534, 65534)
	if err := validateOfflineRoot(root, 65534, 65534); err != nil {
		t.Fatal(err)
	}
	if err := validateOfflineRoot(root, 65533, 65534); err == nil {
		t.Fatal("wrong child identity accepted")
	}
	if err := os.Chmod(filepath.Join(root, "fixture"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := validateOfflineRoot(root, 65534, 65534); err == nil {
		t.Fatal("writable executable accepted")
	}
	if err := os.Chmod(filepath.Join(root, "fixture"), 0555); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "extra"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := validateOfflineRoot(root, 65534, 65534); err == nil {
		t.Fatal("unexpected root contents accepted")
	}
}

// Child mode runs only in the opt-in, trusted static test executable.
func TestOfflineChildFixture(t *testing.T) {
	if os.Getenv("OPENWA_OFFLINE_FIXTURE") != "1" {
		return
	}
	if os.Geteuid() == 0 || os.Getegid() == 0 {
		t.Fatal("privileged child")
	}
	if _, err := os.ReadFile("/etc/passwd"); err == nil {
		t.Fatal("host path readable")
	}
	if err := os.WriteFile("/fixture", []byte("bad"), 0600); err == nil {
		t.Fatal("fixture writable")
	}
	// A new network namespace has no usable host loopback listener.
	// Host port is supplied as a test argument, not as an allowed route.
	port := os.Args[len(os.Args)-1]
	conn, err := net.DialTimeout("tcp4", "127.0.0.1:"+port, time.Second)
	if err == nil {
		conn.Close()
		t.Fatal("host loopback reachable")
	}
	if err := os.WriteFile("/work/proof", []byte("offline-fixture-ok"), 0600); err != nil {
		t.Fatal(err)
	}
	time.Sleep(60 * time.Second)
}

func TestRealLinuxOfflineFixture(t *testing.T) {
	parent := os.Getenv("OPENWA_TEST_CGROUP_PARENT")
	if parent == "" || os.Getenv("OPENWA_TEST_OFFLINE_ISOLATION") != "1" {
		t.Skip("requires opt-in dedicated host with cgroup and namespace permissions")
	}
	uid, err := strconv.ParseUint(os.Getenv("OPENWA_TEST_CHILD_UID"), 10, 32)
	if err != nil {
		t.Fatal(err)
	}
	gid, err := strconv.ParseUint(os.Getenv("OPENWA_TEST_CHILD_GID"), 10, 32)
	if err != nil {
		t.Fatal(err)
	}
	root := fixtureRoot(t, uint32(uid), uint32(gid))
	recovery := t.TempDir()
	if err := os.Chmod(recovery, 0700); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	port := strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
	scope, err := StartOfflineFixture(Config{Args: []string{"-test.run=^TestOfflineChildFixture$", "--", port}, CgroupParent: parent, RecoveryRoot: recovery, UID: uint32(uid), GID: uint32(gid)}, root)
	if err != nil {
		t.Fatal(err)
	}
	cleanup := func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := scope.StopAndVerify(ctx); err != nil {
			t.Error(err)
		}
	}
	defer cleanup()
	deadline := time.Now().Add(5 * time.Second)
	for {
		data, err := os.ReadFile(filepath.Join(root, "work", "proof"))
		if err == nil && string(data) == "offline-fixture-ok" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("fixture did not demonstrate isolation")
		}
		time.Sleep(25 * time.Millisecond)
	}
}
