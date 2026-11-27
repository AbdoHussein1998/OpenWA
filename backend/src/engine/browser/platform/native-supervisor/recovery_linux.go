package supervisor

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// The record is created and fsynced BEFORE starting a child; an exclusive lock
// is retained for the lifetime of the supervisor. Recovery never kills by PID.
type recoveryRecord struct {
	Boot, Parent, Name string
	Device, Inode      uint64
}
type recoveryLease struct {
	file *os.File
	path string
}

func safeRecoveryRoot(root string) error {
	if !filepath.IsAbs(root) || filepath.Clean(root) != root {
		return errors.New("SUPERVISOR_RECOVERY_ROOT_UNSAFE")
	}
	real, e := filepath.EvalSymlinks(root)
	if e != nil || real != root {
		return errors.New("SUPERVISOR_RECOVERY_ROOT_UNSAFE")
	}
	info, e := os.Stat(root)
	if e != nil || !info.IsDir() || info.Mode().Perm() != 0700 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return errors.New("SUPERVISOR_RECOVERY_ROOT_UNSAFE")
	}
	return nil
}
func scopeIdentity(dir string) (recoveryRecord, error) {
	var r recoveryRecord
	boot, e := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if e != nil {
		return r, e
	}
	info, e := os.Lstat(dir)
	if e != nil || !info.IsDir() {
		return r, errors.New("SUPERVISOR_RECOVERY_SCOPE_UNKNOWN")
	}
	st := info.Sys().(*syscall.Stat_t)
	r = recoveryRecord{Boot: strings.TrimSpace(string(boot)), Parent: filepath.Dir(dir), Name: filepath.Base(dir), Device: uint64(st.Dev), Inode: st.Ino}
	return r, nil
}
func syncDirectory(root string) error {
	f, e := os.Open(root)
	if e != nil {
		return e
	}
	defer f.Close()
	return f.Sync()
}
func newRecoveryLease(root, dir string) (*recoveryLease, error) {
	if e := safeRecoveryRoot(root); e != nil {
		return nil, e
	}
	r, e := scopeIdentity(dir)
	if e != nil {
		return nil, e
	}
	name := filepath.Join(root, r.Name+".json")
	f, e := os.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if e != nil {
		return nil, e
	}
	fail := func(err error) (*recoveryLease, error) { f.Close(); return nil, err }
	if e = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); e != nil {
		return fail(e)
	}
	if e = json.NewEncoder(f).Encode(r); e != nil {
		return fail(e)
	}
	if e = f.Sync(); e != nil {
		return fail(e)
	}
	if e = syncDirectory(root); e != nil {
		return fail(e)
	}
	return &recoveryLease{file: f, path: name}, nil
}

// Check the held journal before removing it. Trusted recovery directory required.
func assertRecoveryRecordIdentity(f *os.File, path string) error {
	held, err := f.Stat()
	if err != nil {
		return err
	}
	current, err := os.Lstat(path)
	if err != nil || !current.Mode().IsRegular() || !os.SameFile(held, current) ||
		held.Sys().(*syscall.Stat_t).Nlink != 1 || current.Sys().(*syscall.Stat_t).Nlink != 1 {
		return errors.New("SUPERVISOR_RECOVERY_RECORD_CHANGED")
	}
	return nil
}
func (l *recoveryLease) clear() error {
	if l == nil {
		return nil
	}
	defer l.file.Close()
	if e := assertRecoveryRecordIdentity(l.file, l.path); e != nil {
		return e
	}
	if e := os.Remove(l.path); e != nil {
		return e
	}
	return syncDirectory(filepath.Dir(l.path))
}
func validScopeName(name string) bool {
	if !strings.HasPrefix(name, "openwa-") || len(name) <= 7 || len(name) > 64 {
		return false
	}
	for _, c := range name[7:] {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

// RecoverFixtureScope stops a crashed Linux fixture supervisor's recorded cgroup.
// Run only after fencing application/profile owners. Missing/changed identities,
// live locks, other boots and malformed records require operator reconciliation.
// Not a general process-kill API or a profile-lease release authority.
func RecoverFixtureScope(ctx context.Context, root, parent, name string) error {
	if e := ctx.Err(); e != nil {
		return e
	}
	if e := safeRecoveryRoot(root); e != nil {
		return e
	}
	if !validScopeName(name) {
		return errors.New("SUPERVISOR_RECOVERY_NAME_INVALID")
	}
	if !filepath.IsAbs(parent) || filepath.Clean(parent) != parent || parent == "/sys/fs/cgroup" {
		return errors.New("SUPERVISOR_RECOVERY_PARENT_UNSAFE")
	}
	real, e := filepath.EvalSymlinks(parent)
	if e != nil || real != parent {
		return errors.New("SUPERVISOR_RECOVERY_PARENT_UNSAFE")
	}
	info, e := os.Stat(parent)
	if e != nil || !info.IsDir() || info.Mode().Perm()&0022 != 0 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return errors.New("SUPERVISOR_RECOVERY_PARENT_UNSAFE")
	}
	var fs syscall.Statfs_t
	if e = syscall.Statfs(parent, &fs); e != nil || fs.Type != cgroup2Magic {
		return errors.New("SUPERVISOR_CGROUP_V2_REQUIRED")
	}
	p := filepath.Join(root, name+".json")
	fd, e := syscall.Open(p, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0)
	if e != nil {
		return e
	}
	f := os.NewFile(uintptr(fd), p)
	defer f.Close()
	info, e = f.Stat()
	if e != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) || info.Size() > 4096 {
		return errors.New("SUPERVISOR_RECOVERY_RECORD_INVALID")
	}
	if e = syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB); e != nil {
		return errors.New("SUPERVISOR_RECOVERY_OWNER_ACTIVE")
	}
	if e = assertRecoveryRecordIdentity(f, p); e != nil {
		return e
	}
	var r recoveryRecord
	dec := json.NewDecoder(io.LimitReader(f, 4097))
	dec.DisallowUnknownFields()
	if e = dec.Decode(&r); e != nil {
		return errors.New("SUPERVISOR_RECOVERY_RECORD_INVALID")
	}
	var extra any
	if dec.Decode(&extra) != io.EOF {
		return errors.New("SUPERVISOR_RECOVERY_RECORD_INVALID")
	}
	dir := filepath.Join(parent, name)
	current, e := scopeIdentity(dir)
	if e != nil || r != current || r.Parent != parent || r.Name != name {
		return errors.New("SUPERVISOR_RECOVERY_SCOPE_MISMATCH")
	}
	if e = os.WriteFile(filepath.Join(dir, "cgroup.kill"), []byte("1"), 0); e != nil {
		return errors.New("SUPERVISOR_CGROUP_KILL_FAILED")
	}
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		empty, e := cgroupEmpty(dir)
		if e != nil {
			return e
		}
		if empty {
			if e = os.Remove(dir); e != nil {
				return e
			}
			if e = assertRecoveryRecordIdentity(f, p); e != nil {
				return e
			}
			if e = os.Remove(p); e != nil {
				return e
			}
			return syncDirectory(root)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}
