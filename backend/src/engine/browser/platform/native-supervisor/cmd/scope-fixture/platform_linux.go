package main

import (
	"context"
	supervisor "openwa/native-supervisor"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func configureBrokenPipe() { signal.Ignore(syscall.SIGPIPE) }
func recoverFixture(name string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return supervisor.RecoverFixtureScope(ctx, os.Getenv("OPENWA_TEST_RECOVERY_ROOT"), os.Getenv("OPENWA_TEST_CGROUP_PARENT"), name)
}
