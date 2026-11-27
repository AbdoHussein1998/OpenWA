package supervisor

import (
	"os"
	"testing"
)

func TestInvalidPath(t *testing.T) {
	if s, err := Start(Config{Executable: "relative.exe", Dir: t.TempDir()}); err == nil || s != nil {
		t.Fatal("relative executable must be rejected")
	}
}
func TestNulArgument(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if s, err := Start(Config{Executable: exe, Dir: t.TempDir(), Args: []string{"bad\x00arg"}}); err == nil || s != nil {
		t.Fatal("NUL argument must be rejected")
	}
}

func TestInvalidResourceBudget(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, budget := range []ResourceBudget{{MaxTasks: 0, MaxMemoryBytes: 1}, {MaxTasks: 1, MaxMemoryBytes: 0}} {
		if err := validate(Config{Executable: exe, Dir: t.TempDir(), Budget: &budget}); err == nil {
			t.Fatal("unbounded budget accepted")
		}
	}
}
