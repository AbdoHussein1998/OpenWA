//go:build linux && (amd64 || arm64)

package supervisor

import (
	"errors"
	"runtime"
	"syscall"
	"unsafe"
)

// This is a limited defense-in-depth policy, not a full browser syscall
// allowlist. It denies selected privileged interfaces and io_uring. The
// browser sandbox, namespaces, identity, resource budgets, network policy
// and dedicated file descriptors must be enforced independently.
func restrictedSyscalls() []uint32 {
	denied := []uint32{syscall.SYS_MOUNT, syscall.SYS_UMOUNT2, syscall.SYS_PIVOT_ROOT, syscall.SYS_PTRACE, syscall.SYS_KEXEC_LOAD, syscall.SYS_INIT_MODULE, syscall.SYS_DELETE_MODULE, syscall.SYS_ADD_KEY, syscall.SYS_REQUEST_KEY, syscall.SYS_KEYCTL, syscall.SYS_PERF_EVENT_OPEN}
	// Numbers missing in some versions of Go's frozen syscall package.
	if runtime.GOARCH == "amd64" {
		denied = append(denied, 304, 313, 321, 323, 320)
	} else {
		denied = append(denied, 265, 273, 280, 282, 294)
	} // open_by_handle_at, finit_module, bpf, userfaultfd, kexec_file_load
	// New mount API, io_uring, process_vm_readv/writev (arch-specific below).
	denied = append(denied, 425, 426, 427, 428, 429, 430, 431, 432, 433, 442)
	if runtime.GOARCH == "amd64" {
		denied = append(denied, 310, 311)
	} else {
		denied = append(denied, 270, 271)
	}
	return denied
}

func enableNoNewPrivileges() error {
	_, _, e := syscall.Syscall6(syscall.SYS_PRCTL, 38, 1, 0, 0, 0, 0) // PR_SET_NO_NEW_PRIVS
	if e != 0 {
		return errors.New("SUPERVISOR_NO_NEW_PRIVS_FAILED")
	}
	got, _, e := syscall.Syscall6(syscall.SYS_PRCTL, 39, 0, 0, 0, 0, 0) // PR_GET_NO_NEW_PRIVS
	if e != 0 || got != 1 {
		return errors.New("SUPERVISOR_NO_NEW_PRIVS_UNVERIFIED")
	}
	return nil
}

// Caller must be a dedicated trusted launcher on a locked OS thread, and
// immediately exec or exit. A filter is irreversible and inherited by exec.
func installLinuxSyscallFilter(denied []uint32) error {
	if len(denied) == 0 || len(denied) > 128 {
		return errors.New("SUPERVISOR_SECCOMP_POLICY_INVALID")
	}
	const (
		loadWord    = 0x20
		jumpEqual   = 0x15
		jumpGE      = 0x35
		ret         = 0x06
		killProcess = 0x80000000
		allow       = 0x7fff0000
		deny        = 0x00050000 | uint32(syscall.EPERM)
	)
	arch := uint32(0xc000003e) // AUDIT_ARCH_X86_64
	if runtime.GOARCH == "arm64" {
		arch = 0xc00000b7
	}
	filter := []syscall.SockFilter{{Code: loadWord, K: 4}, {Code: jumpEqual, Jt: 1, K: arch}, {Code: ret, K: killProcess}, {Code: loadWord, K: 0}}
	// x32 uses the same audit architecture but different syscall numbering.
	if runtime.GOARCH == "amd64" {
		filter = append(filter, syscall.SockFilter{Code: jumpGE, Jf: 1, K: 0x40000000}, syscall.SockFilter{Code: ret, K: killProcess})
	}
	for _, nr := range denied {
		filter = append(filter, syscall.SockFilter{Code: jumpEqual, Jf: 1, K: nr}, syscall.SockFilter{Code: ret, K: deny})
	}
	filter = append(filter, syscall.SockFilter{Code: ret, K: allow})
	program := syscall.SockFprog{Len: uint16(len(filter)), Filter: &filter[0]}
	_, _, e := syscall.Syscall6(syscall.SYS_PRCTL, 22, 2, uintptr(unsafe.Pointer(&program)), 0, 0, 0) // PR_SET_SECCOMP, SECCOMP_MODE_FILTER
	runtime.KeepAlive(filter)
	runtime.KeepAlive(&program)
	if e != 0 {
		return errors.New("SUPERVISOR_SECCOMP_INSTALL_FAILED")
	}
	return nil
}
