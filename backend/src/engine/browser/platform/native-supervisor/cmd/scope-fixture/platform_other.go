//go:build !linux

package main

import "errors"

func configureBrokenPipe()        {}
func recoverFixture(string) error { return errors.New("SUPERVISOR_FIXTURE_RECOVERY_UNSUPPORTED") }
