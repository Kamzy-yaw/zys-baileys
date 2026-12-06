package media

import (
	"context"
	"errors"
	"io"
	"math"
	"testing"
	"time"
)

func TestPCMFrameSourceOwnsValidatedFrames(t *testing.T) {
	source, err := NewPCMFrameSource(MLowPCMFormat(), 1)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()

	samples, err := MLowPCMFormat().SamplesPerFrame()
	if err != nil || samples != 960 {
		t.Fatalf("MLow samples per frame = %d, err=%v", samples, err)
	}
	input := make([]float32, samples)
	input[0] = 0.5
	if err := source.Send(context.Background(), PCMFrame{Sequence: 17, Samples: input}); err != nil {
		t.Fatal(err)
	}
	input[0] = -0.5
	frame, err := source.ReadFrame(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if frame.Sequence != 17 || frame.Samples[0] != 0.5 {
		t.Fatalf("source did not retain frame ownership: %+v", frame)
	}

	bad := make([]float32, samples)
	bad[4] = float32(math.NaN())
	if err := source.Send(context.Background(), PCMFrame{Sequence: 18, Samples: bad}); !errors.Is(err, ErrInvalidSourceFrame) {
		t.Fatalf("expected normalized PCM validation error, got %v", err)
	}
}

func TestPCMFrameSourceBackpressureCancellationAndEOF(t *testing.T) {
	source, err := NewPCMFrameSource(MLowPCMFormat(), 1)
	if err != nil {
		t.Fatal(err)
	}
	frame := PCMFrame{Sequence: 1, Samples: make([]float32, 960)}
	if err := source.Send(context.Background(), frame); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := source.Send(ctx, PCMFrame{Sequence: 2, Samples: make([]float32, 960)}); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected canceled blocked send, got %v", err)
	}
	if err := source.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := source.ReadFrame(context.Background()); err != nil {
		t.Fatalf("closed source should drain queued PCM before EOF: %v", err)
	}
	if _, err := source.ReadFrame(context.Background()); !errors.Is(err, io.EOF) {
		t.Fatalf("expected EOF after buffered PCM drains, got %v", err)
	}
}

func TestPCMFrameSourceReadCanBeCanceled(t *testing.T) {
	source, err := NewPCMFrameSource(MLowPCMFormat(), 1)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Millisecond)
	defer cancel()
	if _, err := source.ReadFrame(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected deadline exceeded, got %v", err)
	}
}

func TestPCMSourceFramePassesThroughMLowSession(t *testing.T) {
	source, err := NewPCMFrameSource(MLowPCMFormat(), 1)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	session := NewMediaSession()
	defer session.Close()

	frame := PCMFrame{Sequence: 77, Samples: make([]float32, 960)}
	frame.Samples[0] = 0.1
	if err := source.Send(context.Background(), frame); err != nil {
		t.Fatal(err)
	}
	read, err := source.ReadFrame(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := session.ProcessPCMFrame(source.Format(), read); err != nil {
		t.Fatal(err)
	}
	encoded, ok := session.PopEncodedAudio()
	if !ok || encoded.Sequence != frame.Sequence || len(encoded.Payload) == 0 {
		t.Fatalf("unexpected encoded frame: %+v, ok=%v", encoded, ok)
	}
	if _, err := session.ProcessPCMFrame(PCMFormat{SampleRateHz: 48000, Channels: 1, SampleFormat: PCMSampleFloat32, FrameDuration: 20 * time.Millisecond}, read); !errors.Is(err, ErrInvalidAudioFormat) {
		t.Fatalf("expected unsupported profile rejection, got %v", err)
	}
}
