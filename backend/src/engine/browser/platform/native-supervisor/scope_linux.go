package supervisor

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const cgroup2Magic = 0x63677270

type linuxScope struct {
	mu               sync.Mutex
	dir              string
	cmd              *exec.Cmd
	exited           chan struct{}
	stopped          bool
	stopping         bool
	relay            *privateStreamRelay
	recovery         *recoveryLease
	networkNamespace *os.File // pinned only for isolated offline fixtures
}

// Start puts the child in a fresh cgroup at creation (clone3), not by migrating
// an already executing PID. There is deliberately no setsid-only fallback.
// Requires a trusted, pre-delegated parent and a separate unprivileged child UID.
func Start(c Config) (Scope, error) {
	return startLinuxScope(c, "")
}

// startLinuxScope accepts a private, validated fixture root only from the
// offline test boundary. Normal legacy fixture behavior is unchanged.
func startLinuxScope(c Config, offlineRoot string) (Scope, error) {
	if err := validate(c); err != nil {
		return nil, err
	}
	if c.UID == 0 || c.GID == 0 || c.UID == uint32(os.Geteuid()) ||
		!filepath.IsAbs(c.CgroupParent) || filepath.Clean(c.CgroupParent) == "/sys/fs/cgroup" {
		return nil, errors.New("SUPERVISOR_CGROUP_DELEGATION_REQUIRED")
	}
	parent := filepath.Clean(c.CgroupParent)
	real, err := filepath.EvalSymlinks(parent)
	if err != nil || real != parent {
		return nil, errors.New("SUPERVISOR_CGROUP_PARENT_UNSAFE")
	}
	var fs syscall.Statfs_t
	if err := syscall.Statfs(parent, &fs); err != nil || fs.Type != cgroup2Magic {
		return nil, errors.New("SUPERVISOR_CGROUP_V2_REQUIRED")
	}
	info, err := os.Stat(parent)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0022 != 0 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return nil, errors.New("SUPERVISOR_CGROUP_PARENT_UNSAFE")
	}
	dir, err := os.MkdirTemp(parent, "openwa-")
	if err != nil {
		return nil, errors.New("SUPERVISOR_CGROUP_CREATE_FAILED")
	}
	started := false
	defer func() {
		if !started {
			_ = os.Remove(dir)
		}
	}()
	if c.Budget != nil {
		if err := applyCgroupBudget(dir, *c.Budget); err != nil {
			return nil, err
		}
	}
	// Both controls must be present before executing anything.
	kill, err := os.OpenFile(filepath.Join(dir, "cgroup.kill"), os.O_WRONLY, 0)
	if err != nil {
		return nil, errors.New("SUPERVISOR_CGROUP_KILL_UNAVAILABLE")
	}
	kill.Close()
	if empty, err := cgroupEmpty(dir); err != nil || !empty {
		return nil, errors.New("SUPERVISOR_CGROUP_NOT_EMPTY")
	}
	fd, err := os.Open(dir)
	if err != nil {
		return nil, errors.New("SUPERVISOR_CGROUP_OPEN_FAILED")
	}
	defer fd.Close()
	cmd := exec.Command(c.Executable, c.Args...)
	cmd.Dir = c.Dir
	cmd.Env = append([]string{}, c.Env...)
	cmd.SysProcAttr = &syscall.SysProcAttr{UseCgroupFD: true, CgroupFD: int(fd.Fd()), Setsid: true,
		Credential: &syscall.Credential{Uid: c.UID, Gid: c.GID, Groups: []uint32{}}}
	if offlineRoot != "" {
		// Go applies chroot and credentials in the child before exec. A new
		// disconnected network namespace and IPC namespace are fixture-only.
		cmd.SysProcAttr.Chroot = offlineRoot
		cmd.SysProcAttr.Cloneflags = syscall.CLONE_NEWNET | syscall.CLONE_NEWIPC
		// Go makes the unshared mount tree recursively private before chroot.
		cmd.SysProcAttr.Unshareflags = syscall.CLONE_NEWNS
	}
	var recovery *recoveryLease
	if c.RecoveryRoot != "" {
		recovery, err = newRecoveryLease(c.RecoveryRoot, dir)
		if err != nil {
			return nil, errors.New("SUPERVISOR_RECOVERY_RECORD_FAILED")
		}
	}
	if err := cmd.Start(); err != nil {
		empty, checkErr := cgroupEmpty(dir)
		if checkErr != nil || !empty {
			started = true // retain scope for recovery, even though Start failed
			if recovery != nil {
				_ = recovery.file.Close()
			}
			return nil, errors.New("SUPERVISOR_LAUNCH_RECOVERY_REQUIRED")
		}
		if err := os.Remove(dir); err != nil {
			started = true
			if recovery != nil {
				_ = recovery.file.Close()
			}
			return nil, errors.New("SUPERVISOR_LAUNCH_RECOVERY_REQUIRED")
		}
		started = true // already removed, don't retry in defer
		if err := recovery.clear(); err != nil {
			return nil, errors.New("SUPERVISOR_RECOVERY_RECORD_CLEANUP_FAILED")
		}
		return nil, errors.New("SUPERVISOR_ATOMIC_CGROUP_LAUNCH_FAILED")
	}
	started = true
	scope := &linuxScope{dir: dir, cmd: cmd, exited: make(chan struct{}), recovery: recovery}
	// Pin the private namespace before starting Wait: the unreaped root PID
	// cannot be recycled while opening this handle. Never use a caller PID.
	var namespaceErr error
	if offlineRoot != "" {
		scope.networkNamespace, namespaceErr = pinOfflineNetworkNamespace(scope.RootPID())
	}
	go func() { _ = cmd.Wait(); close(scope.exited) }()
	if namespaceErr != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := scope.StopAndVerify(ctx); err != nil {
			if recovery != nil {
				_ = recovery.file.Close()
			}
			return nil, errors.New("SUPERVISOR_LAUNCH_RECOVERY_REQUIRED")
		}
		return nil, namespaceErr
	}
	return scope, nil
}

func cgroupEmpty(dir string) (bool, error) {
	data, err := os.ReadFile(filepath.Join(dir, "cgroup.events"))
	if err != nil {
		return false, err
	}
	var seen, empty bool
	for _, line := range strings.Split(string(data), "\n") {
		if !strings.HasPrefix(line, "populated ") {
			continue
		}
		if seen || (line != "populated 0" && line != "populated 1") {
			return false, errors.New("SUPERVISOR_CGROUP_STATUS_UNKNOWN")
		}
		seen, empty = true, line == "populated 0"
	}
	if !seen {
		return false, errors.New("SUPERVISOR_CGROUP_STATUS_UNKNOWN")
	}
	return empty, nil
}
func (s *linuxScope) RootPID() int { return s.cmd.Process.Pid }
func (s *linuxScope) StopAndVerify(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	// Once teardown begins, refuse new transports even if kernel cleanup fails.
	// Relay shutdown is not evidence of cgroup termination; retain recovery on uncertainty.
	s.stopping = true
	if s.relay != nil {
		s.relay.stop()
		s.relay = nil
	}
	// cgroup.kill kills all descendants, including ones that changed PGID/SID.
	if err := os.WriteFile(filepath.Join(s.dir, "cgroup.kill"), []byte("1"), 0); err != nil {
		return errors.New("SUPERVISOR_CGROUP_KILL_FAILED")
	}
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		empty, err := cgroupEmpty(s.dir)
		if err != nil {
			return errors.New("SUPERVISOR_CGROUP_STATUS_UNKNOWN")
		}
		if empty {
			select {
			case <-s.exited:
				if err := os.Remove(s.dir); err != nil {
					return errors.New("SUPERVISOR_CGROUP_REMOVE_FAILED")
				}
				if err := s.recovery.clear(); err != nil {
					return errors.New("SUPERVISOR_RECOVERY_RECORD_CLEANUP_FAILED")
				}
				if s.networkNamespace != nil {
					_ = s.networkNamespace.Close()
					s.networkNamespace = nil
				}
				s.stopped = true
				return nil
			default:
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

// Kernel controls must exist and reflect the exact requested limit before launch.
// A missing delegated controller never silently becomes an unlimited scope.
func applyCgroupBudget(dir string, b ResourceBudget) error {
	if b.MaxTasks == 0 || b.MaxMemoryBytes == 0 {
		return errors.New("SUPERVISOR_RESOURCE_BUDGET_INVALID")
	}
	for _, item := range []struct {
		name  string
		value uint64
	}{{"pids.max", uint64(b.MaxTasks)}, {"memory.max", b.MaxMemoryBytes}} {
		path := filepath.Join(dir, item.name)
		value := strconv.FormatUint(item.value, 10)
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_TRUNC, 0)
		if err != nil {
			return errors.New("SUPERVISOR_CGROUP_BUDGET_UNAVAILABLE")
		}
		_, err = f.WriteString(value)
		closeErr := f.Close()
		if err != nil || closeErr != nil {
			return errors.New("SUPERVISOR_CGROUP_BUDGET_FAILED")
		}
		got, err := os.ReadFile(path)
		if err != nil || strings.TrimSpace(string(got)) != value {
			return errors.New("SUPERVISOR_CGROUP_BUDGET_UNVERIFIED")
		}
	}
	return nil
}
