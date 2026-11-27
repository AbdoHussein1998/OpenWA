//go:build linux && (amd64 || arm64)

package supervisor

import (
	"debug/elf"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestFilesystemPolicyValidation(t *testing.T) {
	for _, p := range []filesystemPolicy{{[]string{"/"}, "/work"}, {[]string{"/a"}, "/a/work"}, {[]string{"/a", "/a"}, "/work"}, {[]string{"/a/../b"}, "/work"}, {nil, "/work"}} {
		if validateFilesystemPolicy(p) == nil {
			t.Fatalf("accepted unsafe policy: %+v", p)
		}
	}
	if err := validateFilesystemPolicy(filesystemPolicy{[]string{"/a", "/ab"}, "/work"}); err != nil {
		t.Fatal(err)
	}
}
func TestRealLandlockFilesystem(t *testing.T) {
	if os.Getenv("OPENWA_LANDLOCK_TEST_MODE") == "launch" {
		root := os.Getenv("OPENWA_LANDLOCK_TEST_ROOT")
		exe := filepath.Join(root, "read", "fixture")
		err := execWithFilesystemPolicy(filesystemPolicy{[]string{filepath.Join(root, "read")}, filepath.Join(root, "work")}, exe, []string{exe, "-test.run=^TestRealLandlockFilesystem$"}, []string{"OPENWA_LANDLOCK_TEST_MODE=child", "OPENWA_LANDLOCK_TEST_ROOT=" + root})
		t.Fatal(err)
	}
	if os.Getenv("OPENWA_LANDLOCK_TEST_MODE") == "child" {
		root := os.Getenv("OPENWA_LANDLOCK_TEST_ROOT")
		if b, e := os.ReadFile(filepath.Join(root, "read", "data")); e != nil || string(b) != "allowed" {
			t.Fatalf("read rule failed: %v", e)
		}
		if _, e := os.ReadFile(filepath.Join(root, "secret")); !os.IsPermission(e) {
			t.Fatalf("outside read not denied: %v", e)
		}
		if e := os.WriteFile(filepath.Join(root, "read", "data"), []byte("bad"), 0600); !os.IsPermission(e) {
			t.Fatalf("read-only write not denied: %v", e)
		}
		if e := os.WriteFile(filepath.Join(root, "work", "data"), []byte("ok"), 0600); e != nil {
			t.Fatal(e)
		}
		if e := os.Rename(filepath.Join(root, "work", "data"), filepath.Join(root, "work", "renamed")); e != nil {
			t.Fatal(e)
		}
		if e := os.Truncate(filepath.Join(root, "secret"), 0); !os.IsPermission(e) {
			t.Fatalf("outside truncate not denied: %v", e)
		}
		if e := os.WriteFile(filepath.Join(root, "work", "proof"), []byte("ok"), 0600); e != nil {
			t.Fatal(e)
		}
		return
	}
	if _, err := landlockABI(); err != nil {
		if os.Getenv("OPENWA_REQUIRE_LANDLOCK") == "1" {
			t.Fatal(err)
		}
		t.Skip(err)
	}
	root := t.TempDir()
	for _, d := range []string{"read", "work"} {
		if e := os.Mkdir(filepath.Join(root, d), 0700); e != nil {
			t.Fatal(e)
		}
	}
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	binary, e := elf.Open(exe)
	if e != nil {
		t.Fatal(e)
	}
	for _, prog := range binary.Progs {
		if prog.Type == elf.PT_INTERP {
			binary.Close()
			if os.Getenv("OPENWA_REQUIRE_LANDLOCK") == "1" {
				t.Fatal("use CGO_ENABLED=0 for the Landlock test")
			}
			t.Skip("static test executable required; use CGO_ENABLED=0")
		}
	}
	binary.Close()
	b, e := os.ReadFile(exe)
	if e != nil {
		t.Fatal(e)
	}
	for name, data := range map[string][]byte{"read/fixture": b, "read/data": []byte("allowed"), "secret": []byte("secret")} {
		if e := os.WriteFile(filepath.Join(root, name), data, 0700); e != nil {
			t.Fatal(e)
		}
	}
	cmd := exec.Command(exe, "-test.run=^TestRealLandlockFilesystem$")
	cmd.Env = append(os.Environ(), "OPENWA_LANDLOCK_TEST_MODE=launch", "OPENWA_LANDLOCK_TEST_ROOT="+root)
	if out, e := cmd.CombinedOutput(); e != nil {
		t.Fatalf("kernel enforcement test failed: %v\n%s", e, out)
	}
	if b, e := os.ReadFile(filepath.Join(root, "work", "proof")); e != nil || string(b) != "ok" {
		t.Fatal("missing kernel proof")
	}
	if b, e := os.ReadFile(filepath.Join(root, "secret")); e != nil || string(b) != "secret" {
		t.Fatal("outside file changed")
	}
}
