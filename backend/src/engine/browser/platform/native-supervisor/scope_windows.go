//go:build windows && (amd64 || arm64)

package supervisor

import (
	"context"
	"errors"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

var kernel = syscall.NewLazyDLL("kernel32.dll")
var createJob = kernel.NewProc("CreateJobObjectW")
var setJob = kernel.NewProc("SetInformationJobObject")
var queryJob = kernel.NewProc("QueryInformationJobObject")
var terminateJob = kernel.NewProc("TerminateJobObject")
var resumeThread = kernel.NewProc("ResumeThread")

// Windows JOBOBJECT_EXTENDED_LIMIT_INFORMATION, 64-bit ABI.
type basicLimits struct {
	PerProcessUserTimeLimit, PerJobUserTimeLimit int64
	LimitFlags                                   uint32
	MinimumWorkingSetSize, MaximumWorkingSetSize uintptr
	ActiveProcessLimit                           uint32
	Affinity                                     uintptr
	PriorityClass, SchedulingClass               uint32
}
type extendedLimits struct {
	Basic                                                                        basicLimits
	IO                                                                           [6]uint64
	ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed uintptr
}
type basicAccounting struct {
	TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime int64
	TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses     uint32
}
type windowsScope struct {
	mu           sync.Mutex
	job, process syscall.Handle
	pid          int
	stopping     bool
	stopped      bool
}

// Start creates a non-inheritable, unnamed Job Object with kill-on-close. The
// process is created suspended and atomically bound to the job at creation.
// This proves process-tree membership only; it does not restrict filesystem or
// network access and uses the calling account's token. Not production-ready.
func Start(c Config) (Scope, error) {
	return startWindowsScope(c, 0)
}

func startWindowsScope(c Config, token syscall.Token) (result Scope, startErr error) {
	if err := validate(c); err != nil {
		return nil, err
	}
	exe, err := syscall.UTF16PtrFromString(c.Executable)
	if err != nil {
		return nil, err
	}
	cwd, err := syscall.UTF16PtrFromString(c.Dir)
	if err != nil {
		return nil, err
	}
	parts := []string{syscall.EscapeArg(c.Executable)}
	for _, arg := range c.Args {
		parts = append(parts, syscall.EscapeArg(arg))
	}
	line, err := syscall.UTF16PtrFromString(strings.Join(parts, " "))
	if err != nil {
		return nil, err
	}
	env, err := syscall.UTF16FromString("")
	if err != nil {
		return nil, err
	}
	env = env[:0]
	for _, item := range c.Env {
		v, e := syscall.UTF16FromString(item)
		if e != nil {
			return nil, e
		}
		env = append(env, v...)
	}
	if len(env) == 0 {
		env = append(env, 0)
	}
	env = append(env, 0)
	j, _, _ := createJob.Call(0, 0)
	if j == 0 {
		return nil, errors.New("SUPERVISOR_JOB_CREATE_FAILED")
	}
	job := syscall.Handle(j)
	success := false
	defer func() {
		if !success {
			_ = syscall.CloseHandle(job)
		}
	}()
	limits := extendedLimits{}
	limits.Basic.LimitFlags = 0x2000 // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; no breakaway
	if c.Budget != nil {
		limits.Basic.LimitFlags |= 0x8 | 0x200 // ACTIVE_PROCESS | JOB_MEMORY
		limits.Basic.ActiveProcessLimit = c.Budget.MaxTasks
		limits.JobMemoryLimit = uintptr(c.Budget.MaxMemoryBytes)
	}
	ok, _, _ := setJob.Call(j, 9, uintptr(unsafe.Pointer(&limits)), unsafe.Sizeof(limits))
	if ok == 0 {
		return nil, errors.New("SUPERVISOR_JOB_POLICY_FAILED")
	}
	// Read back policy before process creation. Incompatible nested-job or
	// limit policies must not silently become unrestricted scopes.
	var actual extendedLimits
	ok, _, _ = queryJob.Call(j, 9, uintptr(unsafe.Pointer(&actual)), unsafe.Sizeof(actual), 0)
	if ok == 0 || actual.Basic.LimitFlags&limits.Basic.LimitFlags != limits.Basic.LimitFlags || actual.Basic.LimitFlags&(0x800|0x1000) != 0 {
		return nil, errors.New("SUPERVISOR_JOB_POLICY_UNVERIFIED")
	}
	if c.Budget != nil && (actual.Basic.ActiveProcessLimit != limits.Basic.ActiveProcessLimit || actual.JobMemoryLimit != limits.JobMemoryLimit) {
		return nil, errors.New("SUPERVISOR_JOB_BUDGET_UNVERIFIED")
	}
	var pi syscall.ProcessInformation
	if err := createProcessInJob(job, token, exe, line, &env[0], cwd, &pi); err != nil {
		return nil, err
	}
	defer syscall.CloseHandle(pi.Thread)
	defer func() {
		if !success {
			// Even an unexpected ResumeThread result can leave descendants running.
			// Also explicitly terminate the root in case membership could not
			// be established. Job accounting alone cannot prove its exit.
			_ = syscall.TerminateProcess(pi.Process, 1)
			// Verify the entire Job Object, not only the root process.
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := terminateAndVerifyWindowsJob(ctx, job, pi.Process); err != nil {
				// Never report a clean start refusal if exit could not be proved.
				startErr = errors.New("SUPERVISOR_LAUNCH_RECOVERY_REQUIRED")
			}
			_ = syscall.CloseHandle(pi.Process)
		}
	}()
	var member int32
	ok, _, _ = isProcessInJob.Call(uintptr(pi.Process), j, uintptr(unsafe.Pointer(&member)))
	if ok == 0 || member == 0 {
		return nil, errors.New("SUPERVISOR_JOB_MEMBERSHIP_UNVERIFIED")
	}
	previous, _, _ := resumeThread.Call(uintptr(pi.Thread))
	if uint32(previous) != 1 {
		return nil, errors.New("SUPERVISOR_JOB_RESUME_FAILED")
	}
	success = true
	return &windowsScope{job: job, process: pi.Process, pid: int(pi.ProcessId)}, nil
}
func (s *windowsScope) RootPID() int { return s.pid }
func (s *windowsScope) StopAndVerify(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped {
		return nil
	}
	// Fence all subsequent listener checks even when shutdown is cancelled or
	// uncertain. Keep both handles for a later verified retry.
	s.stopping = true
	if err := terminateAndVerifyWindowsJob(ctx, s.job, s.process); err != nil {
		return err
	}
	_ = syscall.CloseHandle(s.process)
	_ = syscall.CloseHandle(s.job)
	s.stopped = true
	return nil
}

// windowsJobEmpty verifies both job accounting and root-process termination.
// Holding the original handles avoids accepting a recycled PID as evidence.
func windowsJobEmpty(job, process syscall.Handle) (bool, error) {
	var a basicAccounting
	ok, _, _ := queryJob.Call(uintptr(job), 1, uintptr(unsafe.Pointer(&a)), unsafe.Sizeof(a), 0)
	if ok == 0 {
		return false, errors.New("SUPERVISOR_JOB_STATUS_UNKNOWN")
	}
	event, err := syscall.WaitForSingleObject(process, 0)
	if err != nil || (event != 0 && event != 258) {
		return false, errors.New("SUPERVISOR_PROCESS_STATUS_UNKNOWN")
	}
	return a.ActiveProcesses == 0 && event == 0, nil
}

func terminateAndVerifyWindowsJob(ctx context.Context, job, process syscall.Handle) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	// A previous attempt may have terminated all members already. Do not require
	// a second termination call on an empty job to recognize a verified stop.
	if empty, err := windowsJobEmpty(job, process); err != nil || empty {
		return err
	}
	ok, _, _ := terminateJob.Call(uintptr(job), 1)
	if ok == 0 {
		// The job could have become empty between the query and termination.
		if empty, err := windowsJobEmpty(job, process); err == nil && empty {
			return nil
		}
		return errors.New("SUPERVISOR_JOB_TERMINATE_FAILED")
	}
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		if empty, err := windowsJobEmpty(job, process); err != nil || empty {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}
