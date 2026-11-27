//go:build linux && (amd64 || arm64)

package supervisor

import (
	"os"
	"os/exec"
	"runtime"
	"syscall"
	"testing"
)

func TestRealSeccompExecInheritance(t *testing.T) {
	mode := os.Getenv("OPENWA_SECCOMP_TEST_MODE")
	if mode == "launch" {
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		runtime.LockOSThread()
		if err := enableNoNewPrivileges(); err != nil {
			t.Fatal(err)
		}
		// Deny an otherwise harmless syscall in this test only; proves filter
		// enforcement without attempting privileged or destructive operations.
		if err := installLinuxSyscallFilter(append(restrictedSyscalls(), syscall.SYS_GETPPID)); err != nil {
			t.Fatal(err)
		}
		t.Fatal(syscall.Exec(exe, []string{exe, "-test.run=^TestRealSeccompExecInheritance$"}, []string{"OPENWA_SECCOMP_TEST_MODE=child"}))
	}
	if mode == "child" {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		originalTID := syscall.Gettid()
		_, _, e := syscall.Syscall(syscall.SYS_GETPPID, 0, 0, 0)
		if e != syscall.EPERM {
			t.Fatalf("filter not inherited: %v", e)
		}
		got, _, e := syscall.Syscall6(syscall.SYS_PRCTL, 39, 0, 0, 0, 0, 0)
		if e != 0 || got != 1 {
			t.Fatal("no_new_privs not inherited")
		}
		done := make(chan bool, 1)
		go func() {
			runtime.LockOSThread()
			defer runtime.UnlockOSThread()
			_, _, e := syscall.Syscall(syscall.SYS_GETPPID, 0, 0, 0)
			done <- e == syscall.EPERM && syscall.Gettid() != originalTID
		}()
		if !<-done {
			t.Fatal("new thread lacks filter")
		}
		return
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, "-test.run=^TestRealSeccompExecInheritance$")
	cmd.Env = append(os.Environ(), "OPENWA_SECCOMP_TEST_MODE=launch")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("native seccomp test failed: %v\n%s", err, out)
	}
}
