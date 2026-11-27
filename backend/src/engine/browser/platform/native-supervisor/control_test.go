package supervisor

import (
	"bytes"
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

type fixtureScope struct {
	calls int
	fail  bool
}

func (s *fixtureScope) RootPID() int { return 123 }
func (s *fixtureScope) StopAndVerify(context.Context) error {
	s.calls++
	if s.fail {
		return errors.New("uncertain")
	}
	return nil
}
func TestControlStop(t *testing.T) {
	s := &fixtureScope{}
	var out bytes.Buffer
	if err := ServeOwnedScope(strings.NewReader("status\nstop\n"), &out, s, time.Second); err != nil {
		t.Fatal(err)
	}
	if s.calls != 1 || out.String() != "{\"state\":\"started\",\"pid\":123}\n{\"state\":\"owned\",\"pid\":123}\n{\"state\":\"stopped\"}\n" {
		t.Fatalf("%d %s", s.calls, out.String())
	}
}
func TestControlDisconnectAndInvalid(t *testing.T) {
	for _, input := range []string{"", "start /bad\n", strings.Repeat("x", 1000)} {
		s := &fixtureScope{}
		var out bytes.Buffer
		err := ServeOwnedScope(strings.NewReader(input), &out, s, time.Second)
		if s.calls != 1 || (err != nil) != (input != "") {
			t.Fatalf("%d %v", s.calls, err)
		}
	}
}
func TestControlUncertainStop(t *testing.T) {
	s := &fixtureScope{fail: true}
	var out bytes.Buffer
	err := ServeOwnedScope(strings.NewReader("stop\n"), &out, s, time.Second)
	if err == nil || !strings.Contains(out.String(), "recovery-required") || strings.Contains(out.String(), `"stopped"`) {
		t.Fatalf("%v %s", err, out.String())
	}
}

type brokenWriter struct{}

func (brokenWriter) Write([]byte) (int, error) { return 0, errors.New("broken pipe") }
func TestControlOutputFailureStops(t *testing.T) {
	s := &fixtureScope{}
	if err := ServeOwnedScope(strings.NewReader(""), brokenWriter{}, s, time.Second); err == nil || s.calls != 1 {
		t.Fatalf("%v %d", err, s.calls)
	}
}

// Invoked only by the cross-language protocol test; no native process is created.
func TestPrivatePipeProtocolFixture(t *testing.T) {
	if os.Getenv("OPENWA_TEST_PROTOCOL_ONLY") != "1" {
		t.Skip("protocol fixture entrypoint")
	}
	if err := ServeOwnedScope(os.Stdin, os.Stdout, &fixtureScope{}, time.Second); err != nil {
		os.Exit(1)
	}
	os.Exit(0) // do not append Go test runner output to the private protocol
}

func TestBoundControlStop(t *testing.T) {
	binding := strings.Repeat("a", 64)
	s := &fixtureScope{}
	var out bytes.Buffer
	if err := ServeBoundOwnedScope(strings.NewReader("status\nstop\n"), &out, s, time.Second, binding); err != nil {
		t.Fatal(err)
	}
	if s.calls != 1 || strings.Count(out.String(), `"bindingSha256":"`+binding+`"`) != 3 || !strings.Contains(out.String(), `"state":"stopped"`) {
		t.Fatalf("%d %s", s.calls, out.String())
	}
}
func TestBoundControlRejectsBadBindingAndStops(t *testing.T) {
	for _, binding := range []string{"", strings.Repeat("A", 64), strings.Repeat("z", 64), "short"} {
		s := &fixtureScope{}
		var out bytes.Buffer
		if err := ServeBoundOwnedScope(strings.NewReader("stop\n"), &out, s, time.Second, binding); err == nil || s.calls != 1 || out.Len() != 0 {
			t.Fatalf("%d %s %v", s.calls, out.String(), err)
		}
	}
}
func TestBoundControlUncertainStop(t *testing.T) {
	s := &fixtureScope{fail: true}
	var out bytes.Buffer
	binding := strings.Repeat("b", 64)
	if err := ServeBoundOwnedScope(strings.NewReader("stop\n"), &out, s, time.Second, binding); err == nil || s.calls != 1 || strings.Count(out.String(), binding) != 2 || strings.Contains(out.String(), `"state":"stopped"`) {
		t.Fatalf("%d %s %v", s.calls, out.String(), err)
	}
}

// Test process entry point only. No cgroup or uploaded executable is created.
func TestBoundPrivatePipeProtocolFixture(t *testing.T) {
	binding := os.Getenv("OPENWA_TEST_BOUND_PROTOCOL_DIGEST")
	if binding == "" {
		t.Skip("protocol fixture entrypoint")
	}
	if err := ServeBoundOwnedScope(os.Stdin, os.Stdout, &fixtureScope{}, time.Second, binding); err != nil {
		os.Exit(1)
	}
	os.Exit(0)
}
