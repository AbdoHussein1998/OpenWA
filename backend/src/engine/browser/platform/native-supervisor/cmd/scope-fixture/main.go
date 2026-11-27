// scope-fixture is a DEVELOPMENT-ONLY private-pipe supervisor exercise. It can
// launch only itself in a fixed sleep-fixture mode. Never install as a service.
package main

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"time"

	supervisor "openwa/native-supervisor"
)

func run() error {
	if len(os.Args) == 3 && os.Args[1] == "recover-fixture" {
		return recoverFixture(os.Args[2])
	}
	if len(os.Args) == 2 && os.Args[1] == "fixture-child" {
		time.Sleep(2 * time.Minute)
		return nil
	}
	if len(os.Args) != 2 || os.Args[1] != "serve-fixture" {
		return fmt.Errorf("SUPERVISOR_FIXTURE_COMMAND_INVALID")
	}
	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("SUPERVISOR_FIXTURE_PATH_UNKNOWN")
	}
	exe, err = filepath.EvalSymlinks(exe)
	if err != nil {
		return fmt.Errorf("SUPERVISOR_FIXTURE_PATH_UNKNOWN")
	}
	c := supervisor.Config{Executable: exe, Dir: filepath.Dir(exe), Args: []string{"fixture-child"}, Env: []string{}}
	if runtime.GOOS == "linux" {
		uid, e1 := strconv.ParseUint(os.Getenv("OPENWA_TEST_CHILD_UID"), 10, 32)
		gid, e2 := strconv.ParseUint(os.Getenv("OPENWA_TEST_CHILD_GID"), 10, 32)
		if e1 != nil || e2 != nil {
			return fmt.Errorf("SUPERVISOR_FIXTURE_IDENTITY_REQUIRED")
		}
		c.UID, c.GID = uint32(uid), uint32(gid)
		c.CgroupParent = os.Getenv("OPENWA_TEST_CGROUP_PARENT")
		c.RecoveryRoot = os.Getenv("OPENWA_TEST_RECOVERY_ROOT")
		if c.RecoveryRoot == "" {
			return fmt.Errorf("SUPERVISOR_FIXTURE_RECOVERY_ROOT_REQUIRED")
		}
	} else if runtime.GOOS == "windows" {
		c.Env = []string{"SystemRoot=" + os.Getenv("SystemRoot")}
	}
	scope, err := supervisor.Start(c)
	if err != nil {
		return err
	}
	return supervisor.ServeOwnedScope(os.Stdin, os.Stdout, scope, 10*time.Second)
}
func main() {
	configureBrokenPipe()
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
