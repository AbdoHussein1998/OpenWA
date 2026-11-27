package supervisor

import (
	"bufio"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"time"
)

// ServeOwnedScope is a single-use control protocol for an already-created trusted
// fixture scope. The caller MUST provide private inherited pipes, not a socket,
// public HTTP endpoint, or package-controlled streams. No launch requests, paths,
// credentials or arbitrary PIDs are accepted. EOF and malformed commands trigger
// verified teardown. A failed teardown is NOT a clean exit.
func ServeOwnedScope(in io.Reader, out io.Writer, scope Scope, stopTimeout time.Duration) error {
	return serveOwnedScope(in, out, scope, stopTimeout, "", false)
}

// ServeBoundOwnedScope adds an attempt correlation digest to every response.
// The digest must come from a trusted host-owned launch transaction, NOT a
// plugin or an HTTP caller. This does not authenticate the helper, pin an
// executable, or certify isolation. It is not wired to a production command.
func ServeBoundOwnedScope(in io.Reader, out io.Writer, scope Scope, stopTimeout time.Duration, binding string) error {
	return serveOwnedScope(in, out, scope, stopTimeout, binding, true)
}

func serveOwnedScope(in io.Reader, out io.Writer, scope Scope, stopTimeout time.Duration, binding string, bound bool) (result error) {
	if scope == nil || stopTimeout <= 0 {
		return errors.New("SUPERVISOR_CONTROL_CONFIG_INVALID")
	}
	stopped := false
	attempted := false
	stop := func() error {
		if stopped {
			return nil
		}
		if attempted {
			return errors.New("SUPERVISOR_CONTROL_RECOVERY_REQUIRED")
		}
		attempted = true
		ctx, cancel := context.WithTimeout(context.Background(), stopTimeout)
		defer cancel()
		if err := scope.StopAndVerify(ctx); err != nil {
			return errors.New("SUPERVISOR_CONTROL_RECOVERY_REQUIRED")
		}
		stopped = true
		return nil
	}
	defer func() {
		if err := stop(); err != nil {
			result = err
		}
	}()
	// Validate after installing the teardown defer: a bad correlation value
	// must not orphan an already owned scope.
	if bound {
		decoded, err := hex.DecodeString(binding)
		if err != nil || len(decoded) != 32 || strings.ToLower(binding) != binding {
			return errors.New("SUPERVISOR_CONTROL_BINDING_INVALID")
		}
	}
	enc := json.NewEncoder(out)
	send := func(state string, pid int) error {
		return enc.Encode(struct {
			State   string `json:"state"`
			PID     int    `json:"pid,omitempty"`
			Binding string `json:"bindingSha256,omitempty"`
		}{state, pid, binding})
	}
	if err := send("started", scope.RootPID()); err != nil {
		return err
	}
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 32), 64)
	for scanner.Scan() {
		switch scanner.Text() {
		case "status":
			// Scope ownership is retained; this is NOT a process liveness attestation.
			if err := send("owned", scope.RootPID()); err != nil {
				return err
			}
		case "stop":
			if err := stop(); err != nil {
				_ = send("recovery-required", 0)
				return err
			}
			return send("stopped", 0)
		default:
			return errors.New("SUPERVISOR_CONTROL_COMMAND_INVALID")
		}
	}
	if scanner.Err() != nil {
		return errors.New("SUPERVISOR_CONTROL_READ_FAILED")
	}
	return nil
}
