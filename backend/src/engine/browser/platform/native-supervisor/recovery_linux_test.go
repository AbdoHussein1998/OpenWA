package supervisor

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"
)

func TestRecoveryRecordAndLock(t *testing.T) {
	root := t.TempDir()
	if e := os.Chmod(root, 0700); e != nil {
		t.Fatal(e)
	}
	dir := filepath.Join(t.TempDir(), "openwa-123")
	if e := os.Mkdir(dir, 0700); e != nil {
		t.Fatal(e)
	}
	l, e := newRecoveryLease(root, dir)
	if e != nil {
		t.Fatal(e)
	}
	defer l.file.Close()
	f, e := os.Open(l.path)
	if e != nil {
		t.Fatal(e)
	}
	defer f.Close()
	if e = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); e == nil {
		t.Fatal("second owner acquired lock")
	}
	var r recoveryRecord
	if e = json.NewDecoder(f).Decode(&r); e != nil {
		t.Fatal(e)
	}
	actual, e := scopeIdentity(dir)
	if e != nil || r != actual {
		t.Fatalf("bad identity %v %v", r, e)
	}
	if e = l.clear(); e != nil {
		t.Fatal(e)
	}
	if _, e = os.Stat(l.path); !os.IsNotExist(e) {
		t.Fatal("record retained")
	}
}
func TestRecoveryUnsafeInputs(t *testing.T) {
	root := t.TempDir()
	if e := os.Chmod(root, 0700); e != nil {
		t.Fatal(e)
	}
	if e := RecoverFixtureScope(context.Background(), root, t.TempDir(), "../escape"); e == nil {
		t.Fatal("bad name")
	}
	if e := RecoverFixtureScope(context.Background(), root, t.TempDir(), "openwa-123"); e == nil {
		t.Fatal("ordinary fs")
	}
	if e := os.Chmod(root, 0755); e != nil {
		t.Fatal(e)
	}
	if e := safeRecoveryRoot(root); e == nil {
		t.Fatal("unsafe root")
	}
}

// Opt-in real crash recovery: a subprocess launches the trusted sleep fixture
// and is killed while its cgroup is populated. The parent recovers by record,
// not PID. The subprocess is the Go test binary, not an uploaded executable.
func TestRecoveryCrashFixture(t *testing.T) {
	if os.Getenv("OPENWA_RECOVERY_TEST_CHILD") != "1" {
		return
	}
	uid, e := strconv.ParseUint(os.Getenv("OPENWA_TEST_CHILD_UID"), 10, 32)
	if e != nil {
		t.Fatal(e)
	}
	gid, e := strconv.ParseUint(os.Getenv("OPENWA_TEST_CHILD_GID"), 10, 32)
	if e != nil {
		t.Fatal(e)
	}
	s, e := Start(Config{Executable: "/bin/sleep", Args: []string{"60"}, Dir: "/", CgroupParent: os.Getenv("OPENWA_TEST_CGROUP_PARENT"), RecoveryRoot: os.Getenv("OPENWA_RECOVERY_TEST_ROOT"), UID: uint32(uid), GID: uint32(gid)})
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(os.Getenv("OPENWA_RECOVERY_TEST_MARKER"), []byte(filepath.Base(s.(*linuxScope).dir)), 0600); e != nil {
		t.Fatal(e)
	}
	time.Sleep(60 * time.Second)
}
func TestRealCrashRecovery(t *testing.T) {
	parent := os.Getenv("OPENWA_TEST_CGROUP_PARENT")
	if parent == "" {
		t.Skip("requires explicitly delegated writable cgroup-v2 parent")
	}
	root, err := os.MkdirTemp("", "openwa-recovery-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("Recovery test journal root: %s", root)
	t.Cleanup(func() {
		if !t.Failed() {
			_ = os.RemoveAll(root)
		}
	})
	if e := os.Chmod(root, 0700); e != nil {
		t.Fatal(e)
	}
	marker := filepath.Join(t.TempDir(), "scope")
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	cmd := exec.Command(exe, "-test.run=^TestRecoveryCrashFixture$")
	cmd.Env = append(os.Environ(), "OPENWA_RECOVERY_TEST_CHILD=1", "OPENWA_RECOVERY_TEST_ROOT="+root, "OPENWA_RECOVERY_TEST_MARKER="+marker)
	if e = cmd.Start(); e != nil {
		t.Fatal(e)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	var name string
	deadline := time.Now().Add(5 * time.Second)
	for {
		b, e := os.ReadFile(marker)
		if e == nil && validScopeName(string(b)) {
			name = string(b)
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("fixture scope not created")
		}
		time.Sleep(25 * time.Millisecond)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if e = RecoverFixtureScope(ctx, root, parent, name); e == nil || e.Error() != "SUPERVISOR_RECOVERY_OWNER_ACTIVE" {
		t.Fatalf("live owner not fenced: %v", e)
	}
	if e = cmd.Process.Kill(); e != nil {
		t.Fatal(e)
	}
	_ = cmd.Wait()
	if e = RecoverFixtureScope(ctx, root, parent, name); e != nil {
		t.Fatal(e)
	}
	if _, e = os.Stat(filepath.Join(parent, name)); !os.IsNotExist(e) {
		t.Fatal("scope retained")
	}
}

func TestRecoveryRecordReplacementRetained(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(t.TempDir(), "openwa-123")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	lease, err := newRecoveryLease(root, dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(lease.path, lease.path+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lease.path, []byte("replacement"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := lease.clear(); err == nil || err.Error() != "SUPERVISOR_RECOVERY_RECORD_CHANGED" {
		t.Fatalf("expected recovery refusal, got %v", err)
	}
	got, err := os.ReadFile(lease.path)
	if err != nil || string(got) != "replacement" {
		t.Fatalf("replacement lost: %s %v", got, err)
	}
}
