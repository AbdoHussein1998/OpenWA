//go:build linux && (amd64 || arm64)

package supervisor

import (
	"errors"
	"path/filepath"
	"runtime"
	"syscall"
	"unsafe"
)

// Landlock syscall numbers are shared by Linux amd64 and arm64. ABI 3 is
// required to mediate truncation as well as rename/link (ABI 2).
const (
	landlockCreate      = 444
	landlockAdd         = 445
	landlockRestrict    = 446
	landlockVersion     = 1
	landlockPathBeneath = 1
	landlockRead        = uint64(1<<0 | 1<<2 | 1<<3) // execute, read file, read dir
	landlockWorkspace   = uint64(1<<1 | 1<<2 | 1<<3 | 1<<4 | 1<<5 | 1<<7 | 1<<8 | 1<<13 | 1<<14)
	landlockHandledV3   = uint64((1 << 15) - 1)
)

type landlockRuleset struct{ AccessFS uint64 }
type landlockPath struct {
	Access   uint64
	ParentFD int32
}

// filesystemPolicy is host-owned, never derived from a package manifest. The
// read-only roots are executable/dependency directories; the writable root
// is a dedicated workspace. Paths must be canonical and protected by the
// host from replacement. This policy does not establish network isolation,
// control pre-opened descriptors, or certify browser compatibility.
type filesystemPolicy struct {
	ReadOnly  []string
	Workspace string
}

func validateFilesystemPolicy(p filesystemPolicy) error {
	if len(p.ReadOnly) == 0 || len(p.ReadOnly) > 64 {
		return errors.New("SUPERVISOR_LANDLOCK_ROOTS_INVALID")
	}
	all := append(append([]string{}, p.ReadOnly...), p.Workspace)
	for i, path := range all {
		if !filepath.IsAbs(path) || filepath.Clean(path) != path || path == "/" {
			return errors.New("SUPERVISOR_LANDLOCK_ROOTS_INVALID")
		}
		for _, prev := range all[:i] {
			if path == prev || filepathHasParent(path, prev) || filepathHasParent(prev, path) {
				return errors.New("SUPERVISOR_LANDLOCK_ROOTS_OVERLAP")
			}
		}
	}
	return nil
}
func filepathHasParent(child, parent string) bool {
	rel, err := filepath.Rel(parent, child)
	return err == nil && rel != ".." && rel != "." && !filepath.IsAbs(rel) && !(len(rel) >= 3 && rel[:3] == "../")
}
func landlockABI() (int, error) {
	v, _, e := syscall.Syscall(landlockCreate, 0, 0, landlockVersion)
	if e != 0 || v < 3 {
		return 0, errors.New("SUPERVISOR_LANDLOCK_ABI_UNSUPPORTED")
	}
	return int(v), nil
}

// execWithFilesystemPolicy is a one-way pre-exec boundary for a dedicated
// trusted launcher process. Never invoke it in the long-running supervisor.
// The locked thread is replaced by exec; all new browser threads inherit the
// restriction. Caller MUST exit on error, never retry without restrictions.
// Caller must also close all nonessential inherited descriptors before entry.
func execWithFilesystemPolicy(p filesystemPolicy, executable string, argv, env []string) error {
	if err := validateFilesystemPolicy(p); err != nil {
		return err
	}
	if !filepath.IsAbs(executable) || filepath.Clean(executable) != executable || len(argv) == 0 {
		return errors.New("SUPERVISOR_LANDLOCK_EXEC_INVALID")
	}
	allowed := false
	for _, root := range p.ReadOnly {
		if filepathHasParent(executable, root) {
			allowed = true
		}
	}
	if !allowed {
		return errors.New("SUPERVISOR_LANDLOCK_EXEC_INVALID")
	}
	abi, err := landlockABI()
	if err != nil {
		return err
	}
	handled := landlockHandledV3
	if abi >= 5 {
		handled |= 1 << 15
	} // IOCTL_DEV: deny by default
	attr := landlockRuleset{handled}
	fd, _, e := syscall.Syscall(landlockCreate, uintptr(unsafe.Pointer(&attr)), unsafe.Sizeof(attr), 0)
	if e != 0 {
		return errors.New("SUPERVISOR_LANDLOCK_CREATE_FAILED")
	}
	defer syscall.Close(int(fd))
	syscall.CloseOnExec(int(fd))
	add := func(path string, access uint64) error {
		real, err := filepath.EvalSymlinks(path)
		if err != nil || real != path {
			return errors.New("SUPERVISOR_LANDLOCK_PATH_UNSAFE")
		}
		const oPath = 0x200000
		dir, e := syscall.Open(path, oPath|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
		if e != nil {
			return errors.New("SUPERVISOR_LANDLOCK_PATH_UNSAFE")
		}
		defer syscall.Close(dir)
		rule := landlockPath{access, int32(dir)}
		_, _, errno := syscall.Syscall6(landlockAdd, fd, landlockPathBeneath, uintptr(unsafe.Pointer(&rule)), 0, 0, 0)
		if errno != 0 {
			return errors.New("SUPERVISOR_LANDLOCK_RULE_FAILED")
		}
		return nil
	}
	for _, root := range p.ReadOnly {
		if err := add(root, landlockRead); err != nil {
			return err
		}
	}
	if err := add(p.Workspace, landlockWorkspace); err != nil {
		return err
	}
	runtime.LockOSThread()
	// Do not unlock after this point. The caller must exit if exec fails.
	if err := enableNoNewPrivileges(); err != nil {
		return err
	}
	_, _, e = syscall.Syscall(landlockRestrict, fd, 0, 0)
	if e != 0 {
		return errors.New("SUPERVISOR_LANDLOCK_RESTRICT_FAILED")
	}
	if err := installLinuxSyscallFilter(restrictedSyscalls()); err != nil {
		return err
	}
	return syscall.Exec(executable, argv, env)
}
