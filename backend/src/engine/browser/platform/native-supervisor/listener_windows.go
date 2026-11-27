//go:build windows && (amd64 || arm64)

package supervisor

import (
	"errors"
	"syscall"
	"unsafe"
)

var tcpTable = syscall.NewLazyDLL("iphlpapi.dll").NewProc("GetExtendedTcpTable")
var isProcessInJob = kernel.NewProc("IsProcessInJob")

func readWindowsListenerTable(ipv6 bool) ([]tcpListener, error) {
	family := uintptr(2)
	if ipv6 {
		family = 23
	}
	var size uint32
	result, _, _ := tcpTable.Call(0, uintptr(unsafe.Pointer(&size)), 0, family, 3, 0)
	if result != 122 {
		return nil, errors.New("SUPERVISOR_TCP_TABLE_UNAVAILABLE")
	}
	for attempts := 0; attempts < 4; attempts++ {
		if size < 4 || size > 64*1024*1024 {
			return nil, errors.New("SUPERVISOR_TCP_TABLE_SIZE_INVALID")
		}
		b := make([]byte, size)
		result, _, _ = tcpTable.Call(uintptr(unsafe.Pointer(&b[0])), uintptr(unsafe.Pointer(&size)), 0, family, 3, 0)
		if result == 122 {
			continue
		}
		if result != 0 || size > uint32(len(b)) {
			return nil, errors.New("SUPERVISOR_TCP_TABLE_UNAVAILABLE")
		}
		return parseListenerTable(b[:size], ipv6)
	}
	return nil, errors.New("SUPERVISOR_TCP_TABLE_UNSTABLE")
}
func windowsListenerOwner(port uint16) (uint32, error) {
	v4, e := readWindowsListenerTable(false)
	if e != nil {
		return 0, e
	}
	v6, e := readWindowsListenerTable(true)
	if e != nil {
		return 0, e
	}
	return uniqueLoopbackOwner(port, v4, v6)
}

// AssertWindowsFixtureListener checks the owner of an IPv4 loopback listener
// against the actual Job Object, retaining the owner process handle over a
// second inventory. This is point-in-time evidence, NOT connection binding,
// sandboxing, or an admission attestation. No caller-supplied PID is trusted.
func AssertWindowsFixtureListener(scope Scope, port uint16) error {
	s, ok := scope.(*windowsScope)
	if !ok {
		return errors.New("SUPERVISOR_JOB_SCOPE_REQUIRED")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped || s.stopping {
		return errors.New("SUPERVISOR_JOB_SCOPE_STOPPED")
	}
	pid, e := windowsListenerOwner(port)
	if e != nil {
		return e
	}
	p, e := syscall.OpenProcess(0x1000|0x100000, false, pid)
	if e != nil {
		return errors.New("SUPERVISOR_CDP_OWNER_UNAVAILABLE")
	}
	defer syscall.CloseHandle(p)
	assertMember := func() error {
		var inJob int32
		ok, _, _ := isProcessInJob.Call(uintptr(p), uintptr(s.job), uintptr(unsafe.Pointer(&inJob)))
		if ok == 0 || inJob == 0 {
			return errors.New("SUPERVISOR_CDP_OWNER_OUTSIDE_JOB")
		}
		state, e := syscall.WaitForSingleObject(p, 0)
		if e != nil || state != 258 {
			return errors.New("SUPERVISOR_CDP_OWNER_NOT_RUNNING")
		}
		return nil
	}
	if e = assertMember(); e != nil {
		return e
	}
	again, e := windowsListenerOwner(port)
	if e != nil || again != pid {
		return errors.New("SUPERVISOR_CDP_OWNER_CHANGED")
	}
	return assertMember()
}
