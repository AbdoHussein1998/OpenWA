//go:build windows && (amd64 || arm64)

package supervisor

import (
	"errors"
	"runtime"
	"syscall"
	"unsafe"
)

var initializeAttributes = kernel.NewProc("InitializeProcThreadAttributeList")
var updateAttribute = kernel.NewProc("UpdateProcThreadAttribute")
var deleteAttributes = kernel.NewProc("DeleteProcThreadAttributeList")

type startupInfoEx struct {
	syscall.StartupInfo
	Attributes unsafe.Pointer
}

// createProcessInJob binds the job during kernel process creation, rather than
// assigning a suspended process afterward. A crash between those older calls
// could leave an unowned suspended process. No legacy fallback is allowed.
func createProcessInJob(job syscall.Handle, token syscall.Token, exe, line, env, cwd *uint16, pi *syscall.ProcessInformation) error {
	for _, proc := range []*syscall.LazyProc{initializeAttributes, updateAttribute, deleteAttributes} {
		if err := proc.Find(); err != nil {
			return errors.New("SUPERVISOR_ATOMIC_JOB_UNAVAILABLE")
		}
	}
	var size uintptr
	ok, _, e := initializeAttributes.Call(0, 1, 0, uintptr(unsafe.Pointer(&size)))
	if ok != 0 || e != syscall.Errno(122) || size == 0 || size > 65536 {
		return errors.New("SUPERVISOR_JOB_ATTRIBUTES_FAILED")
	}
	storage := make([]uintptr, (size+unsafe.Sizeof(uintptr(0))-1)/unsafe.Sizeof(uintptr(0)))
	ptr := unsafe.Pointer(&storage[0])
	ok, _, _ = initializeAttributes.Call(uintptr(ptr), 1, 0, uintptr(unsafe.Pointer(&size)))
	if ok == 0 {
		return errors.New("SUPERVISOR_JOB_ATTRIBUTES_FAILED")
	}
	defer func() { deleteAttributes.Call(uintptr(ptr)); runtime.KeepAlive(storage); runtime.KeepAlive(&job) }()
	// PROC_THREAD_ATTRIBUTE_JOB_LIST. Supported on Windows 10 / Server 2016+.
	ok, _, _ = updateAttribute.Call(uintptr(ptr), 0, 0x0002000D, uintptr(unsafe.Pointer(&job)), unsafe.Sizeof(job), 0, 0)
	if ok == 0 {
		return errors.New("SUPERVISOR_ATOMIC_JOB_UNAVAILABLE")
	}
	si := startupInfoEx{Attributes: ptr}
	si.Cb = uint32(unsafe.Sizeof(si))
	const flags = 0x4 | 0x400 | 0x08000000 | 0x00080000 // suspended, Unicode env, no window, extended startup info
	var err error
	if token != 0 {
		err = syscall.CreateProcessAsUser(token, exe, line, nil, nil, false, flags, env, cwd, &si.StartupInfo, pi)
	} else {
		err = syscall.CreateProcess(exe, line, nil, nil, false, flags, env, cwd, &si.StartupInfo, pi)
	}
	runtime.KeepAlive(&si)
	if err != nil {
		return errors.New("SUPERVISOR_ATOMIC_JOB_LAUNCH_FAILED")
	}
	return nil
}
