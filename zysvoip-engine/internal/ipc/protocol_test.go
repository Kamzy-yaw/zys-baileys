package ipc

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func TestFrameRoundTrip(t *testing.T) {
	input := Frame{Version: Version, Type: Hello, RequestID: 7, Payload: []byte(`{"protocolVersion":1}`)}
	encoded, err := Encode(input)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := ReadFrame(bytes.NewReader(encoded))
	if err != nil {
		t.Fatal(err)
	}
	if decoded.Type != input.Type || decoded.RequestID != input.RequestID || !bytes.Equal(decoded.Payload, input.Payload) {
		t.Fatalf("round trip mismatch: %#v", decoded)
	}
}

func TestReadRejectsOversizedLengthBeforeAllocating(t *testing.T) {
	header := make([]byte, HeaderBytes)
	copy(header[:4], Magic)
	header[4] = Version
	header[5] = byte(Hello)
	binary.BigEndian.PutUint32(header[16:20], MaxControlBytes+1)
	if _, err := ReadFrame(bytes.NewReader(header)); err == nil {
		t.Fatal("expected oversized payload to be rejected")
	}
}

func TestAudioFrameRequiresExactPayloadLength(t *testing.T) {
	_, err := Encode(Frame{Version: Version, Type: AudioIn, Payload: make([]byte, AudioBytes-1)})
	if err == nil {
		t.Fatal("expected invalid audio payload length to be rejected")
	}
}
