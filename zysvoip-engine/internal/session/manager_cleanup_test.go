package session

import (
	"sync/atomic"
	"testing"
)

func TestStartWithCleanupRunsExactlyOnce(t *testing.T) {
	manager := NewManager()

	var cleanupCalls atomic.Int32

	err := manager.StartWithCleanup(101, func() error {
		cleanupCalls.Add(1)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	if err := manager.Stop(101); err != nil {
		t.Fatal(err)
	}

	if err := manager.Stop(101); err != nil {
		t.Fatal(err)
	}

	if err := manager.StopAll(); err != nil {
		t.Fatal(err)
	}

	if got := cleanupCalls.Load(); got != 1 {
		t.Fatalf("cleanup called %d times, want 1", got)
	}
}
