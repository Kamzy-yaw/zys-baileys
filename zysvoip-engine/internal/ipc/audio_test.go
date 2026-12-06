package ipc

import (
	"encoding/binary"
	"errors"
	"math"
	"testing"
)

func TestAudioPayloadRoundTrip(t *testing.T) {
	pcm := make([]float32, AudioSamples)

	for i := range pcm {
		pcm[i] = float32(math.Sin(float64(i)*0.03)) * 0.5
	}

	input := AudioFrame{
		Sequence: 42,
		PCM:      pcm,
	}

	payload, err := EncodeAudioPayload(input)
	if err != nil {
		t.Fatal(err)
	}

	if len(payload) != AudioBytes {
		t.Fatalf("got %d bytes, want %d", len(payload), AudioBytes)
	}
	if payload[0] != 0 || payload[1] != 0 || payload[2] != 0 || payload[3] != 42 {
		t.Fatalf("sequence is not encoded big-endian: %x", payload[:4])
	}

	output, err := ParseAudioPayload(payload)
	if err != nil {
		t.Fatal(err)
	}

	if output.Sequence != input.Sequence {
		t.Fatalf("sequence mismatch: got %d, want %d",
			output.Sequence, input.Sequence)
	}

	for i := range pcm {
		if output.PCM[i] != pcm[i] {
			t.Fatalf("sample %d mismatch", i)
		}
	}
}

func TestParseAudioPayloadRejectsInvalidSize(t *testing.T) {
	_, err := ParseAudioPayload(make([]byte, AudioBytes-1))
	if !errors.Is(err, ErrInvalidAudioFrame) {
		t.Fatalf("expected ErrInvalidAudioFrame, got %v", err)
	}
}

func TestEncodeAudioPayloadRejectsInvalidSample(t *testing.T) {
	pcm := make([]float32, AudioSamples)
	pcm[10] = float32(math.NaN())

	_, err := EncodeAudioPayload(AudioFrame{
		Sequence: 1,
		PCM:      pcm,
	})

	if !errors.Is(err, ErrInvalidPCMValue) {
		t.Fatalf("expected ErrInvalidPCMValue, got %v", err)
	}
}

func TestEncodeEncodedAudioPayload(t *testing.T) {
	payload, err := EncodeEncodedAudioPayload(42, []byte{1, 2, 3, 4})
	if err != nil {
		t.Fatal(err)
	}
	if len(payload) != AudioBytes {
		t.Fatalf("got %d bytes, want %d", len(payload), AudioBytes)
	}
	if binary.BigEndian.Uint32(payload[:4]) != 42 {
		t.Fatalf("unexpected sequence: %d", binary.BigEndian.Uint32(payload[:4]))
	}
	if binary.BigEndian.Uint32(payload[4:8]) != 4 {
		t.Fatalf("unexpected payload length")
	}
	if string(payload[8:12]) != string([]byte{1, 2, 3, 4}) {
		t.Fatalf("unexpected encoded payload")
	}
}
