
package session

import (
	"errors"
	"sync"
	"sync/atomic"
	"testing"
)

func TestStartDuplicateAndUnknownSession(t *testing.T) {
	m := NewManager()

	if err := m.Start(1); err != nil {
		t.Fatal(err)
	}

	if err := m.Start(1); !errors.Is(err, ErrAlreadyExists) {
		t.Fatalf("expected ErrAlreadyExists, got %v", err)
	}

	if err := m.Stop(99); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
}

func TestStopIsIdempotent(t *testing.T) {
	m := NewManager()

	if err := m.Start(1); err != nil {
		t.Fatal(err)
	}

	if err := m.Stop(1); err != nil {
		t.Fatal(err)
	}

	if err := m.Stop(1); err != nil {
		t.Fatalf("second stop should succeed: %v", err)
	}

	state, err := m.State(1)
	if err != nil {
		t.Fatal(err)
	}

	if state != StateStopped {
		t.Fatalf("expected stopped, got %s", state)
	}
}

func TestConcurrentStopRunsCleanupOnce(t *testing.T) {
	var calls atomic.Int32
	started := make(chan struct{})
	release := make(chan struct{})

	s := &Session{
		state:    StateControlReady,
		stopDone: make(chan struct{}),
		cleanup: func() error {
			calls.Add(1)
			close(started)
			<-release
			return nil
		},
	}

	var wg sync.WaitGroup
	const workers = 10

	wg.Add(workers)

	for i := 0; i < workers; i++ {
		go func() {
			defer wg.Done()
			if err := s.Stop(); err != nil {
				t.Errorf("stop failed: %v", err)
			}
		}()
	}

	<-started
	close(release)
	wg.Wait()

	if got := calls.Load(); got != 1 {
		t.Fatalf("cleanup called %d times, expected 1", got)
	}

	if s.state != StateStopped {
		t.Fatalf("expected stopped, got %s", s.state)
	}
}

func TestCleanupFailureIsNotRetried(t *testing.T) {
	m := NewManager()
	if err := m.Start(1); err != nil {
		t.Fatal(err)
	}

	s, _ := m.get(1)
	expected := errors.New("cleanup failed")
	var calls atomic.Int32

	s.cleanup = func() error {
		calls.Add(1)
		return expected
	}

	if err := m.Stop(1); !errors.Is(err, expected) {
		t.Fatalf("expected cleanup error, got %v", err)
	}

	if err := m.Stop(1); !errors.Is(err, expected) {
		t.Fatalf("expected same cleanup error, got %v", err)
	}

	if calls.Load() != 1 {
		t.Fatalf("cleanup called %d times, expected 1", calls.Load())
	}

	state, _ := m.State(1)
	if state != StateFailed {
		t.Fatalf("expected failed, got %s", state)
	}
}
