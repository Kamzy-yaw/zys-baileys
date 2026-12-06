package media

import (
	"errors"
	"math"
	"testing"
)

func testPCM() []float32 {
	pcm := make([]float32, AudioFrameSize)

	for i := range pcm {
		pcm[i] = 0.5 * float32(math.Sin(
			2*math.Pi*550*float64(i)/AudioSampleRate,
		))
	}

	return pcm
}

func TestMediaSessionRoundTrip(t *testing.T) {
	session := NewMediaSession()
	defer session.Close()

	payload, err := session.ProcessAudioIn(testPCM())
	if err != nil {
		t.Fatalf("ProcessAudioIn: %v", err)
	}

	decoded, err := session.ProcessAudioOut(payload)
	if err != nil {
		t.Fatalf("ProcessAudioOut: %v", err)
	}

	if len(decoded) != AudioFrameSize {
		t.Fatalf("got %d samples, want %d", len(decoded), AudioFrameSize)
	}
}

func TestMediaSessionClose(t *testing.T) {
	session := NewMediaSession()
	session.Close()
	session.Close()

	_, err := session.ProcessAudioIn(testPCM())
	if !errors.Is(err, ErrMediaSessionClosed) {
		t.Fatalf("expected ErrMediaSessionClosed, got %v", err)
	}

	_, err = session.ProcessAudioOut([]byte{1})
	if !errors.Is(err, ErrMediaSessionClosed) {
		t.Fatalf("expected ErrMediaSessionClosed, got %v", err)
	}

	if err := session.Reset(); !errors.Is(err, ErrMediaSessionClosed) {
		t.Fatalf("expected ErrMediaSessionClosed, got %v", err)
	}
}

func TestMediaSessionsAreIndependent(t *testing.T) {
	first := NewMediaSession()
	second := NewMediaSession()

	defer first.Close()
	defer second.Close()

	firstPayload, err := first.ProcessAudioIn(testPCM())
	if err != nil {
		t.Fatal(err)
	}

	secondPayload, err := second.ProcessAudioIn(testPCM())
	if err != nil {
		t.Fatal(err)
	}

	if len(firstPayload) == 0 || len(secondPayload) == 0 {
		t.Fatal("expected non-empty payloads")
	}

	first.Close()

	// Closing the first session must not affect the second.
	_, err = second.ProcessAudioIn(testPCM())
	if err != nil {
		t.Fatalf("second session affected by first session close: %v", err)
	}
}

func TestMediaSessionReset(t *testing.T) {
	session := NewMediaSession()
	defer session.Close()

	if err := session.Reset(); err != nil {
		t.Fatalf("Reset: %v", err)
	}

	payload, err := session.ProcessAudioIn(testPCM())
	if err != nil {
		t.Fatalf("ProcessAudioIn after Reset: %v", err)
	}

	if len(payload) == 0 {
		t.Fatal("expected non-empty payload")
	}
}

func TestMediaSessionQueuedAudio(t *testing.T) {
	s := NewMediaSession()

	pcm := make([]float32, AudioFrameSize)
	for i := range pcm {
		pcm[i] = 0.25
	}

	for sequence := uint32(1); sequence <= 4; sequence++ {
		_, err := s.ProcessAudioInQueued(sequence, pcm)
		if err != nil {
			t.Fatalf("ProcessAudioInQueued: %v", err)
		}
	}

	if got := s.queue.Len(); got != DefaultAudioQueueCapacity {
		t.Fatalf("queue length = %d, want %d",
			got, DefaultAudioQueueCapacity)
	}

	for expected := uint32(2); expected <= 4; expected++ {
		frame, ok := s.PopEncodedAudio()
		if !ok {
			t.Fatal("expected encoded audio frame")
		}

		if frame.Sequence != expected {
			t.Fatalf("sequence = %d, want %d",
				frame.Sequence, expected)
		}

		if len(frame.Payload) == 0 {
			t.Fatal("encoded payload is empty")
		}
	}

	s.Close()
}

func TestMediaSessionPauseResumeAndSkip(t *testing.T) {
	s := NewMediaSession()
	defer s.Close()

	pcm := make([]float32, AudioFrameSize)
	for i := range pcm {
		pcm[i] = 0.25
	}

	if err := s.Pause(); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ProcessAudioInQueued(1, pcm); err != nil {
		t.Fatal(err)
	}
	if got := s.queue.Len(); got != 0 {
		t.Fatalf("paused queue length = %d, want 0", got)
	}

	if err := s.Resume(); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ProcessAudioInQueued(2, pcm); err != nil {
		t.Fatal(err)
	}
	if err := s.Skip(); err != nil {
		t.Fatal(err)
	}
	if got := s.queue.Len(); got != 0 {
		t.Fatalf("skipped queue length = %d, want 0", got)
	}
}
