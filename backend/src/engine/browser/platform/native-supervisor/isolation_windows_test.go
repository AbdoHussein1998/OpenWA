//go:build windows && (amd64 || arm64)

package supervisor

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestRestrictedFixtureToken(t *testing.T) {
	token, err := restrictedFixtureToken()
	if err != nil {
		t.Fatal(err)
	}
	defer token.Close()
	if restricted, _, _ := isTokenRestricted.Call(uintptr(token)); restricted == 0 {
		t.Fatal("unrestricted token")
	}
	if rid, err := integrityRID(token); err != nil || rid != 4096 {
		t.Fatalf("expected low integrity: %v %v", rid, err)
	}
}

func TestRestrictedChildFixture(t *testing.T) {
	if os.Getenv("OPENWA_RESTRICTED_FIXTURE") != "1" {
		return
	}
	process, err := syscall.GetCurrentProcess()
	if err != nil {
		t.Fatal(err)
	}
	var token syscall.Token
	if err := syscall.OpenProcessToken(process, syscall.TOKEN_QUERY, &token); err != nil {
		t.Fatal(err)
	}
	defer token.Close()
	if restricted, _, _ := isTokenRestricted.Call(uintptr(token)); restricted == 0 {
		t.Fatal("child token unrestricted")
	}
	if rid, err := integrityRID(token); err != nil || rid != 4096 {
		t.Fatalf("expected child low integrity: %v %v", rid, err)
	}
	if _, err := os.ReadFile(os.Getenv("OPENWA_RESTRICTED_DENIED_FILE")); err == nil || !os.IsPermission(err) {
		t.Fatal("outside sentinel not denied by ACL")
	}
	if err := os.WriteFile(os.Getenv("OPENWA_RESTRICTED_MARKER"), []byte("restricted-fixture-ok"), 0600); err != nil {
		t.Fatal(err)
	}
	time.Sleep(60 * time.Second)
}

// Operator supplies an ACL-provisioned test directory, a denied sentinel and
// the test binary in an executable location accessible to Restricted Code.
func TestRealWindowsRestrictedFixture(t *testing.T) {
	root, denied := os.Getenv("OPENWA_TEST_RESTRICTED_WORK_ROOT"), os.Getenv("OPENWA_TEST_RESTRICTED_DENIED_FILE")
	if root == "" || denied == "" {
		t.Skip("requires dedicated ACL-provisioned Windows host")
	}
	if !filepath.IsAbs(root) || !filepath.IsAbs(denied) {
		t.Fatal("absolute test paths required")
	}
	if _, err := os.ReadFile(denied); err != nil {
		t.Fatal("ordinary account must be able to read sentinel")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	work, err := os.MkdirTemp(root, "scope-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(work)
	marker := filepath.Join(work, "proof")
	scope, err := StartRestrictedFixture(Config{Executable: exe, Dir: work, Args: []string{"-test.run=^TestRestrictedChildFixture$"}, Env: []string{"SystemRoot=" + os.Getenv("SystemRoot"), "OPENWA_RESTRICTED_FIXTURE=1", "OPENWA_RESTRICTED_DENIED_FILE=" + denied, "OPENWA_RESTRICTED_MARKER=" + marker}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := scope.StopAndVerify(ctx); err != nil {
			t.Error(err)
		}
	}()
	deadline := time.Now().Add(5 * time.Second)
	for {
		data, err := os.ReadFile(marker)
		if err == nil && string(data) == "restricted-fixture-ok" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("restricted child did not produce proof")
		}
		time.Sleep(25 * time.Millisecond)
	}
}
