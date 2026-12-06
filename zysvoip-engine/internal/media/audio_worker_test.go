package media

import (
	"context"
	"errors"
	"testing"
	"time"
)

type testAudioSink struct {
	frames chan EncodedAudioFrame
	err    error
}

func (s *testAudioSink) WriteAudioFrame(
	ctx context.Context,
	frame EncodedAudioFrame,
) error {
	if s.err != nil {
		return s.err
	}

	select {
	case s.frames <- frame:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func TestAudioWorkerProcessesQueuedFrame(t *testing.T) {
	session := NewMediaSession()
	defer session.Close()

	sink := &testAudioSink{
		frames: make(chan EncodedAudioFrame, 1),
	}

	worker, err := StartAudioWorker(
		context.Background(),
		session,
		sink,
	)
	if err != nil {
		t.Fatal(err)
	}

	pcm := make([]float32, AudioFrameSize)
	if _, err := session.ProcessAudioInQueued(42, pcm); err != nil {
		t.Fatal(err)
	}

	select {
	case frame := <-sink.frames:
		if frame.Sequence != 42 {
			t.Fatalf("unexpected sequence: %d", frame.Sequence)
		}
		if len(frame.Payload) == 0 {
			t.Fatal("encoded payload is empty")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("worker did not process queued frame")
	}

	if err := worker.Stop(); err != nil {
		t.Fatal(err)
	}
}

func TestAudioWorkerContinuesAcrossSessionReset(t *testing.T) {
	session := NewMediaSession()
	defer session.Close()

	sink := &testAudioSink{frames: make(chan EncodedAudioFrame, 2)}
	worker, err := StartAudioWorker(context.Background(), session, sink)
	if err != nil {
		t.Fatal(err)
	}
	defer worker.Stop()

	pcm := make([]float32, AudioFrameSize)
	if _, err := session.ProcessAudioInQueued(1, pcm); err != nil {
		t.Fatal(err)
	}
	select {
	case frame := <-sink.frames:
		if frame.Sequence != 1 {
			t.Fatalf("first sequence = %d, want 1", frame.Sequence)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("worker did not process first frame")
	}

	if err := session.Reset(); err != nil {
		t.Fatal(err)
	}
	if _, err := session.ProcessAudioInQueued(2, pcm); err != nil {
		t.Fatal(err)
	}
	select {
	case frame := <-sink.frames:
		if frame.Sequence != 2 {
			t.Fatalf("post-reset sequence = %d, want 2", frame.Sequence)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("worker did not process a frame after reset")
	}
}

func TestAudioWorkerStopsOnSessionClose(t *testing.T) {
	session := NewMediaSession()

	sink := &testAudioSink{
		frames: make(chan EncodedAudioFrame, 1),
	}

	worker, err := StartAudioWorker(
		context.Background(),
		session,
		sink,
	)
	if err != nil {
		t.Fatal(err)
	}

	session.Close()

	select {
	case <-worker.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("worker did not stop after session close")
	}

	if err := worker.Wait(); err != nil {
		t.Fatal(err)
	}
}

func TestAudioWorkerReportsSinkError(t *testing.T) {
	session := NewMediaSession()
	defer session.Close()

	expectedErr := errors.New("test sink failure")
	sink := &testAudioSink{
		frames: make(chan EncodedAudioFrame, 1),
		err:    expectedErr,
	}

	worker, err := StartAudioWorker(
		context.Background(),
		session,
		sink,
	)
	if err != nil {
		t.Fatal(err)
	}

	pcm := make([]float32, AudioFrameSize)
	if _, err := session.ProcessAudioInQueued(7, pcm); err != nil {
		t.Fatal(err)
	}

	select {
	case <-worker.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("worker did not exit after sink error")
	}

	if err := worker.Wait(); !errors.Is(err, expectedErr) {
		t.Fatalf("expected sink error, got: %v", err)
	}
}

func TestAudioWorkerRejectsNilDependencies(t *testing.T) {
	if _, err := StartAudioWorker(
		context.Background(),
		nil,
		&testAudioSink{frames: make(chan EncodedAudioFrame, 1)},
	); !errors.Is(err, ErrNilMediaSession) {
		t.Fatalf("expected ErrNilMediaSession, got %v", err)
	}

	if _, err := StartAudioWorker(
		context.Background(),
		NewMediaSession(),
		nil,
	); !errors.Is(err, ErrNilAudioSink) {
		t.Fatalf("expected ErrNilAudioSink, got %v", err)
	}
}
