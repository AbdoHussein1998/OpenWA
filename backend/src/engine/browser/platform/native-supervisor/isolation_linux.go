package supervisor

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

// StartOfflineFixture is a DEVELOPMENT-ONLY experiment for a pre-provisioned,
// trusted statically linked fixture. It is not an uploaded-package launcher.
// The root must be private, root-owned, contain only /fixture and /work, and
// be protected against external changes for the entire scope lifetime.
// No CDP relay, syscall filter, resource limits or online route is supplied.
func StartOfflineFixture(c Config, root string) (Scope, error) {
	if os.Geteuid() != 0 || c.UID == 0 || c.GID == 0 || c.RecoveryRoot == "" {
		return nil, errors.New("SUPERVISOR_OFFLINE_FIXTURE_IDENTITY_REQUIRED")
	}
	if err := validateOfflineRoot(root, c.UID, c.GID); err != nil {
		return nil, err
	}
	// Never accept an executable location, working directory or inherited
	// environment from the caller. The fixture is resolved inside chroot.
	c.Executable, c.Dir = "/fixture", "/"
	c.Env = []string{"OPENWA_OFFLINE_FIXTURE=1"}
	return startLinuxScope(c, root)
}

func validateOfflineRoot(root string, uid, gid uint32) error {
	bad := errors.New("SUPERVISOR_OFFLINE_FIXTURE_ROOT_UNSAFE")
	if !filepath.IsAbs(root) || filepath.Clean(root) != root || root == "/" {
		return bad
	}
	real, err := filepath.EvalSymlinks(root)
	if err != nil || real != root {
		return bad
	}
	info, err := os.Lstat(root)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0755 || info.Sys().(*syscall.Stat_t).Uid != 0 {
		return bad
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 2 || entries[0].Name() != "fixture" || entries[1].Name() != "work" {
		return bad
	}
	fixture, err := os.Lstat(filepath.Join(root, "fixture"))
	if err != nil || !fixture.Mode().IsRegular() || fixture.Mode().Perm() != 0555 || fixture.Mode()&(os.ModeSetuid|os.ModeSetgid) != 0 {
		return bad
	}
	st := fixture.Sys().(*syscall.Stat_t)
	if st.Uid != 0 || st.Nlink != 1 {
		return bad
	}
	work, err := os.Lstat(filepath.Join(root, "work"))
	if err != nil || !work.IsDir() || work.Mode().Perm() != 0700 {
		return bad
	}
	owner := work.Sys().(*syscall.Stat_t)
	if owner.Uid != uid || owner.Gid != gid {
		return bad
	}
	contents, err := os.ReadDir(filepath.Join(root, "work"))
	if err != nil || len(contents) != 0 {
		return bad
	}
	return nil
}
