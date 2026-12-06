package main

import (
	"bytes"
	"encoding/json"
	"testing"

	"github.com/Kamzy-yaw/zys-baileys/zysvoip-engine/internal/ipc"
)

func TestHandshakePingAndSessionLifecycle(t *testing.T) {
	var input bytes.Buffer
	frames := []ipc.Frame{
		{Version: ipc.Version, Type: ipc.Hello, RequestID: 1, Payload: mustJSON(t, helloPayload{ProtocolVersion: 1, Client: "test", RequiredCapabilities: []string{"ipc.v1"}})},
		{Version: ipc.Version, Type: ipc.Ping, RequestID: 2, Payload: []byte(`{"sentAt":1}`)},
		{Version: ipc.Version, Type: ipc.SessionStart, RequestID: 3, SessionID: 19, Payload: []byte(`{"callId":"test"}`)},
		{Version: ipc.Version, Type: ipc.SessionUpdate, RequestID: 4, SessionID: 19, Payload: []byte(`{"sequence":1}`)},
		{Version: ipc.Version, Type: ipc.SessionStop, RequestID: 5, SessionID: 19, Payload: []byte(`{}`)},
		{Version: ipc.Version, Type: ipc.Shutdown, RequestID: 6, Payload: []byte(`{}`)},
	}

	for _, frame := range frames {
		if err := ipc.WriteFrame(&input, frame); err != nil {
			t.Fatal(err)
		}
	}

	var output bytes.Buffer
	if err := run(&input, &output); err != nil {
		t.Fatal(err)
	}

	first, err := ipc.ReadFrame(&output)
	if err != nil {
		t.Fatal(err)
	}
	if first.Type != ipc.HelloAck || first.RequestID != 1 {
		t.Fatalf("unexpected HELLO response: %#v", first)
	}

	second, err := ipc.ReadFrame(&output)
	if err != nil {
		t.Fatal(err)
	}
	if second.Type != ipc.Pong || second.RequestID != 2 {
		t.Fatalf("unexpected PING response: %#v", second)
	}

	third, err := ipc.ReadFrame(&output)
	if err != nil {
		t.Fatal(err)
	}
	if third.Type != ipc.SessionReady || third.RequestID != 3 || third.SessionID != 19 {
		t.Fatalf("unexpected SESSION_READY response: %#v", third)
	}

	var payload struct {
		State          string `json:"state"`
		SessionCreated bool   `json:"sessionCreated"`
		CodecReady     bool   `json:"codecReady"`
		TransportReady bool   `json:"transportReady"`
		MediaFlowing   bool   `json:"mediaFlowing"`
		MediaActive    bool   `json:"mediaActive"`
		PCMFormat      struct {
			SampleRateHz      int    `json:"sampleRateHz"`
			Channels          int    `json:"channels"`
			SampleFormat      string `json:"sampleFormat"`
			FrameDurationMs   int    `json:"frameDurationMs"`
			SamplesPerChannel int    `json:"samplesPerChannel"`
		} `json:"pcmFormat"`
	}

	if err := json.Unmarshal(third.Payload, &payload); err != nil {
		t.Fatal(err)
	}

	if payload.State != "codec_ready" || !payload.SessionCreated || !payload.CodecReady || payload.TransportReady || payload.MediaFlowing || payload.MediaActive {
		t.Fatalf("unexpected SESSION_READY payload: %#v", payload)
	}
	if payload.PCMFormat.SampleRateHz != 16000 || payload.PCMFormat.Channels != 1 || payload.PCMFormat.SampleFormat != "float32-normalized" || payload.PCMFormat.FrameDurationMs != 60 || payload.PCMFormat.SamplesPerChannel != 960 {
		t.Fatalf("unexpected codec input format: %#v", payload.PCMFormat)
	}

	fourth, err := ipc.ReadFrame(&output)
	if err != nil || fourth.Type != ipc.SessionUpdate || fourth.RequestID != 4 {
		t.Fatalf("unexpected SESSION_UPDATE response: %#v, err=%v", fourth, err)
	}
	fifth, err := ipc.ReadFrame(&output)
	if err != nil || fifth.Type != ipc.SessionStopped || fifth.RequestID != 5 {
		t.Fatalf("unexpected SESSION_STOPPED response: %#v, err=%v", fifth, err)
	}
}

func TestHandshakeRejectsInvalidProtocolVersion(t *testing.T) {
	var input bytes.Buffer
	if err := ipc.WriteFrame(&input, ipc.Frame{
		Version: ipc.Version, Type: ipc.Hello, RequestID: 17,
		Payload: mustJSON(t, helloPayload{ProtocolVersion: 2, Client: "test"}),
	}); err != nil {
		t.Fatal(err)
	}

	var output bytes.Buffer
	if err := run(&input, &output); err != nil {
		t.Fatal(err)
	}
	response, err := ipc.ReadFrame(&output)
	if err != nil {
		t.Fatal(err)
	}
	var payload errorPayload
	if err := json.Unmarshal(response.Payload, &payload); err != nil {
		t.Fatal(err)
	}
	if response.Type != ipc.Error || response.RequestID != 17 || payload.Code != 1002 {
		t.Fatalf("unexpected invalid-version response: frame=%#v payload=%#v", response, payload)
	}
}

func TestShutdownStopsEngineAfterActiveSessions(t *testing.T) {
	var input bytes.Buffer

	frames := []ipc.Frame{
		{
			Version:   ipc.Version,
			Type:      ipc.Hello,
			RequestID: 1,
			Payload: mustJSON(t, helloPayload{
				ProtocolVersion:      1,
				Client:               "test",
				RequiredCapabilities: []string{"ipc.v1"},
			}),
		},
		{
			Version:   ipc.Version,
			Type:      ipc.SessionStart,
			RequestID: 2,
			SessionID: 101,
			Payload:   []byte(`{"callId":"call-101"}`),
		},
		{
			Version:   ipc.Version,
			Type:      ipc.SessionStart,
			RequestID: 3,
			SessionID: 102,
			Payload:   []byte(`{"callId":"call-102"}`),
		},
		{
			Version:   ipc.Version,
			Type:      ipc.Shutdown,
			RequestID: 4,
			Payload:   []byte(`{}`),
		},
	}

	for _, frame := range frames {
		if err := ipc.WriteFrame(&input, frame); err != nil {
			t.Fatal(err)
		}
	}

	var output bytes.Buffer

	if err := run(&input, &output); err != nil {
		t.Fatalf("engine shutdown failed: %v", err)
	}

	expected := []struct {
		messageType ipc.MessageType
		requestID   uint32
		sessionID   uint32
	}{
		{ipc.HelloAck, 1, 0},
		{ipc.SessionReady, 2, 101},
		{ipc.SessionReady, 3, 102},
	}

	for i, want := range expected {
		got, err := ipc.ReadFrame(&output)
		if err != nil {
			t.Fatalf("response %d: %v", i, err)
		}

		if got.Type != want.messageType ||
			got.RequestID != want.requestID ||
			got.SessionID != want.sessionID {
			t.Fatalf("response %d mismatch: got %#v, want %#v", i, got, want)
		}
	}

	if output.Len() != 0 {
		t.Fatalf("unexpected response after SHUTDOWN: %d bytes", output.Len())
	}
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}

func TestDuplicateSessionStartDoesNotReplaceExistingRuntime(t *testing.T) {
	var input bytes.Buffer

	frames := []ipc.Frame{
		{
			Version: ipc.Version, Type: ipc.Hello, RequestID: 1,
			Payload: mustJSON(t, helloPayload{
				ProtocolVersion:      1,
				Client:               "test",
				RequiredCapabilities: []string{"ipc.v1"},
			}),
		},
		{
			Version: ipc.Version, Type: ipc.SessionStart,
			RequestID: 2, SessionID: 55,
			Payload: []byte(`{"callId":"first"}`),
		},
		{
			Version: ipc.Version, Type: ipc.SessionStart,
			RequestID: 3, SessionID: 55,
			Payload: []byte(`{"callId":"duplicate"}`),
		},
		{
			Version: ipc.Version, Type: ipc.Shutdown,
			RequestID: 4,
			Payload:   []byte(`{}`),
		},
	}

	for _, frame := range frames {
		if err := ipc.WriteFrame(&input, frame); err != nil {
			t.Fatal(err)
		}
	}

	var output bytes.Buffer
	if err := run(&input, &output); err != nil {
		t.Fatal(err)
	}

	// HELLO_ACK
	if frame, err := ipc.ReadFrame(&output); err != nil ||
		frame.Type != ipc.HelloAck {
		t.Fatalf("expected HELLO_ACK, got %#v, err=%v", frame, err)
	}

	// First SESSION_START must succeed.
	if frame, err := ipc.ReadFrame(&output); err != nil ||
		frame.Type != ipc.SessionReady {
		t.Fatalf("expected SESSION_READY, got %#v, err=%v", frame, err)
	}

	// Duplicate SESSION_START must fail.
	frame, err := ipc.ReadFrame(&output)
	if err != nil {
		t.Fatal(err)
	}

	if frame.Type != ipc.Error || frame.RequestID != 3 {
		t.Fatalf("expected duplicate SESSION_START error, got %#v", frame)
	}
}
