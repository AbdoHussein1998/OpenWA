package supervisor

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCgroupBudgetControls(t *testing.T) {
	dir := t.TempDir()
	b := ResourceBudget{MaxTasks: 128, MaxMemoryBytes: 268435456}
	if applyCgroupBudget(dir, b) == nil {
		t.Fatal("missing controls accepted")
	}
	for _, name := range []string{"pids.max", "memory.max"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("max\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := applyCgroupBudget(dir, b); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{"pids.max": "128", "memory.max": "268435456"} {
		got, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil || string(got) != want {
			t.Fatalf("%s: %s %v", name, got, err)
		}
	}
	if applyCgroupBudget(dir, ResourceBudget{}) == nil {
		t.Fatal("zero budget accepted")
	}
}
