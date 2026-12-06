package media

import (
	"errors"
	"math"
	"testing"
)

func TestCodecRoundTrip(t *testing.T) {
	encoder := NewCodecEncoder()
	decoder := NewCodecDecoder()

	pcm := make([]float32, AudioFrameSize)

	// 550 Hz test tone, amplitude 0.5.
	for i := range pcm {
		pcm[i] = 0.5 * float32(math.Sin(
			2*math.Pi*550*float64(i)/AudioSampleRate,
		))
	}

	payload, err := encoder.Encode(pcm)
	if err != nil {
		t.Fatalf("Encode() error: %v", err)
	}
	if len(payload) == 0 {
		t.Fatal("Encode() returned empty payload")
	}

	decoded, err := decoder.Decode(payload)
	if err != nil {
		t.Fatalf("Decode() error: %v", err)
	}
	if len(decoded) != AudioFrameSize {
		t.Fatalf("decoded %d samples, want %d", len(decoded), AudioFrameSize)
	}

	for i, sample := range decoded {
		if math.IsNaN(float64(sample)) || math.IsInf(float64(sample), 0) {
			t.Fatalf("decoded sample %d is not finite: %v", i, sample)
		}
	}
}

func TestCodecEncoderRejectsWrongFrameSize(t *testing.T) {
	encoder := NewCodecEncoder()

	_, err := encoder.Encode(make([]float32, AudioFrameSize-1))
	if !errors.Is(err, ErrInvalidPCMFrame) {
		t.Fatalf("expected ErrInvalidPCMFrame, got %v", err)
	}
}

func TestCodecDecoderRejectsEmptyPayload(t *testing.T) {
	decoder := NewCodecDecoder()

	_, err := decoder.Decode(nil)
	if !errors.Is(err, ErrEmptyPayload) {
		t.Fatalf("expected ErrEmptyPayload, got %v", err)
	}
}

func TestCodecReset(t *testing.T) {
	encoder := NewCodecEncoder()
	decoder := NewCodecDecoder()

	encoder.Reset()
	decoder.Reset()
}
