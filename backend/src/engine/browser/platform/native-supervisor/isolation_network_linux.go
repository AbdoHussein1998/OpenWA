package supervisor

import (
	"errors"
	"os"
	"strconv"
	"syscall"
)

// Called only for a root started with CLONE_NEWNET, before it is reaped.
// The returned descriptor pins the namespace, not a mutable PID reference.
func pinOfflineNetworkNamespace(pid int) (*os.File, error) {
	bad := errors.New("SUPERVISOR_PRIVATE_NETWORK_UNVERIFIED")
	if pid <= 0 {
		return nil, bad
	}
	ns, err := os.Open("/proc/" + strconv.Itoa(pid) + "/ns/net")
	if err != nil {
		return nil, bad
	}
	host, err := os.Open("/proc/thread-self/ns/net")
	if err != nil {
		ns.Close()
		return nil, bad
	}
	defer host.Close()
	childInfo, e1 := ns.Stat()
	hostInfo, e2 := host.Stat()
	var fs syscall.Statfs_t
	const nsfsMagic = 0x6e736673
	if e1 != nil || e2 != nil || os.SameFile(childInfo, hostInfo) || syscall.Fstatfs(int(ns.Fd()), &fs) != nil || fs.Type != nsfsMagic {
		ns.Close()
		return nil, bad
	}
	return ns, nil
}
