package session

import (
	"errors"
	"sync"
	"sync/atomic"
	"testing"
)

func TestStopAllConcurrentWithStop(t *testing.T) {
	manager := NewManager()

	if err := manager.Start(1); err != nil {
		t.Fatal(err)
	}

	s, err := manager.get(1)
	if err != nil {
		t.Fatal(err)
	}

	cleanupStarted := make(chan struct{})
	releaseCleanup := make(chan struct{})
	var cleanupCount atomic.Int32

	s.cleanup = func() error {
		close(cleanupStarted)
		<-releaseCleanup
		cleanupCount.Add(1)
		return nil
	}

	stopResult := make(chan error, 1)
	go func() {
		stopResult <- manager.Stop(1)
	}()

	// Pastikan Stop sudah menjalankan cleanup.
	<-cleanupStarted

	stopAllResult := make(chan error, 1)
	go func() {
		stopAllResult <- manager.StopAll()
	}()

	close(releaseCleanup)

	if err := <-stopResult; err != nil {
		t.Fatalf("Stop failed: %v", err)
	}

	if err := <-stopAllResult; err != nil {
		t.Fatalf("StopAll failed: %v", err)
	}

	if got := cleanupCount.Load(); got != 1 {
		t.Fatalf("expected exactly 1 cleanup, got %d", got)
	}

	state, err := manager.State(1)
	if err != nil {
		t.Fatal(err)
	}

	if state != StateStopped {
		t.Fatalf("expected stopped, got %s", state)
	}
}

func TestConcurrentStopAllIsIdempotent(t *testing.T) {
	manager := NewManager()

	const sessionCount = 5
	const goroutineCount = 10

	var cleanupCount atomic.Int32

	for id := uint32(1); id <= sessionCount; id++ {
		if err := manager.Start(id); err != nil {
			t.Fatal(err)
		}

		s, err := manager.get(id)
		if err != nil {
			t.Fatal(err)
		}

		s.cleanup = func() error {
			cleanupCount.Add(1)
			return nil
		}
	}

	start := make(chan struct{})
	var wg sync.WaitGroup
	errs := make(chan error, goroutineCount)

	for i := 0; i < goroutineCount; i++ {
		wg.Add(1)

		go func() {
			defer wg.Done()
			<-start
			errs <- manager.StopAll()
		}()
	}

	close(start)
	wg.Wait()
	close(errs)

	for err := range errs {
		if err != nil {
			t.Errorf("concurrent StopAll failed: %v", err)
		}
	}

	expected := int32(sessionCount)
	if got := cleanupCount.Load(); got != expected {
		t.Fatalf("expected %d cleanups, got %d", expected, got)
	}

	for id := uint32(1); id <= sessionCount; id++ {
		state, err := manager.State(id)
		if err != nil {
			t.Fatal(err)
		}

		if state != StateStopped {
			t.Errorf("session %d: expected stopped, got %s", id, state)
		}
	}
}

func TestStartRacesWithStopAll(t *testing.T) {
	const iterations = 100

	for i := 0; i < iterations; i++ {
		manager := NewManager()
		start := make(chan struct{})

		var wg sync.WaitGroup
		var startErr error
		var stopAllErr error

		wg.Add(2)

		go func() {
			defer wg.Done()
			<-start
			startErr = manager.Start(99)
		}()

		go func() {
			defer wg.Done()
			<-start
			stopAllErr = manager.StopAll()
		}()

		close(start)
		wg.Wait()

		if stopAllErr != nil {
			t.Fatalf("iteration %d: StopAll failed: %v", i, stopAllErr)
		}

		switch {
		case startErr == nil:
			state, err := manager.State(99)
			if err != nil {
				t.Fatalf("iteration %d: started session missing: %v", i, err)
			}

			if state != StateStopped {
				t.Fatalf("iteration %d: expected stopped, got %s", i, state)
			}

		case errors.Is(startErr, ErrManagerStopping):
			if _, err := manager.State(99); !errors.Is(err, ErrNotFound) {
				t.Fatalf("iteration %d: rejected session should not exist, got %v", i, err)
			}

		default:
			t.Fatalf("iteration %d: unexpected Start error: %v", i, startErr)
		}
	}
}
