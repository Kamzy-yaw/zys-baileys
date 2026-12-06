package session

import (
	"errors"
	"sync/atomic"
	"testing"
)

func TestStopAllStopsEverySession(t *testing.T) {
	manager := NewManager()

	for _, id := range []uint32{1, 2, 3} {
		if err := manager.Start(id); err != nil {
			t.Fatal(err)
		}
	}

	var cleanupCount atomic.Int32

	for _, id := range []uint32{1, 2, 3} {
		s, err := manager.get(id)
		if err != nil {
			t.Fatal(err)
		}

		s.cleanup = func() error {
			cleanupCount.Add(1)
			return nil
		}
	}

	if err := manager.StopAll(); err != nil {
		t.Fatalf("StopAll failed: %v", err)
	}

	if got := cleanupCount.Load(); got != 3 {
		t.Fatalf("expected 3 cleanups, got %d", got)
	}

	for _, id := range []uint32{1, 2, 3} {
		state, err := manager.State(id)
		if err != nil {
			t.Fatal(err)
		}

		if state != StateStopped {
			t.Errorf("session %d: expected stopped, got %s", id, state)
		}
	}

	if err := manager.Start(4); !errors.Is(err, ErrManagerStopping) {
		t.Fatalf("expected ErrManagerStopping, got %v", err)
	}
}

func TestStopAllContinuesAfterCleanupFailure(t *testing.T) {
	manager := NewManager()

	for _, id := range []uint32{1, 2, 3} {
		if err := manager.Start(id); err != nil {
			t.Fatal(err)
		}
	}

	var cleanupCount atomic.Int32
	expectedErr := errors.New("simulated cleanup failure")

	for _, id := range []uint32{1, 2, 3} {
		s, err := manager.get(id)
		if err != nil {
			t.Fatal(err)
		}

		sessionID := id

		s.cleanup = func() error {
			cleanupCount.Add(1)

			if sessionID == 2 {
				return expectedErr
			}

			return nil
		}
	}

	err := manager.StopAll()

	if !errors.Is(err, expectedErr) {
		t.Fatalf("expected cleanup error, got %v", err)
	}

	if got := cleanupCount.Load(); got != 3 {
		t.Fatalf("expected all 3 cleanups, got %d", got)
	}

	state1, _ := manager.State(1)
	state2, _ := manager.State(2)
	state3, _ := manager.State(3)

	if state1 != StateStopped || state2 != StateFailed || state3 != StateStopped {
		t.Fatalf("unexpected states: %s, %s, %s", state1, state2, state3)
	}
}
