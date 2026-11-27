// Package supervisor contains experimental, host-owned process-tree primitives.
// It is not a sandbox, an admission attestor or an application launch service.
package supervisor

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
)

// ResourceBudget bounds selected aggregate resources of one owned scope.
type ResourceBudget struct {
	// MaxTasks means threads/tasks on Linux and processes on Windows.
	MaxTasks uint32
	// MaxMemoryBytes is aggregate scope memory, with OS-specific accounting.
	MaxMemoryBytes uint64
}

// Config must come from trusted host code, never a browser package. Args and Env
// must not carry secrets. Each scope owns exactly one process tree.
type Config struct {
	// Optional for transitional fixture callers; production admission must require a budget.
	Budget     *ResourceBudget
	Executable string
	Args       []string
	Dir        string
	Env        []string
	// Linux only: dedicated, trusted cgroup-v2 parent and separate unprivileged identity.
	CgroupParent string
	// Linux only: optional protected directory for durable crash recovery records.
	RecoveryRoot string
	UID, GID     uint32
}

type Scope interface {
	RootPID() int
	// StopAndVerify is serialized and idempotent. On uncertainty it returns an
	// error; callers must retain profile ownership and recovery evidence.
	StopAndVerify(context.Context) error
}

func validate(c Config) error {
	if c.Budget != nil && (c.Budget.MaxTasks == 0 || c.Budget.MaxMemoryBytes == 0 || uint64(uintptr(c.Budget.MaxMemoryBytes)) != c.Budget.MaxMemoryBytes) {
		return errors.New("SUPERVISOR_RESOURCE_BUDGET_INVALID")
	}
	if !filepath.IsAbs(c.Executable) || !filepath.IsAbs(c.Dir) ||
		strings.ContainsRune(c.Executable, 0) || strings.ContainsRune(c.Dir, 0) {
		return errors.New("SUPERVISOR_ABSOLUTE_PATH_REQUIRED")
	}
	for _, arg := range append(append([]string{}, c.Args...), c.Env...) {
		if strings.ContainsRune(arg, 0) {
			return errors.New("SUPERVISOR_ARGUMENT_INVALID")
		}
	}
	return nil
}
