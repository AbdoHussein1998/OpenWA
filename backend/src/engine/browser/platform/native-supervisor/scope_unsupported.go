//go:build !linux && (!windows || (!amd64 && !arm64))

package supervisor

import "errors"

func Start(Config) (Scope, error) { return nil, errors.New("SUPERVISOR_PLATFORM_UNSUPPORTED") }
