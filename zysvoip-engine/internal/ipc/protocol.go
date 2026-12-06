package ipc

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

const (
	Magic                 = "ZVIO"
	Version         uint8 = 1
	HeaderBytes           = 20
	AudioBytes            = 3844
	MaxControlBytes       = 1024 * 1024
	MaxAudioBytes         = 8 * 1024
)

type MessageType uint8

const (
	Hello MessageType = 0x01 + iota
	HelloAck
	Ping
	Pong
	Shutdown
)

const (
	SessionStart   MessageType = 0x10
	SessionReady   MessageType = 0x11
	SessionUpdate  MessageType = 0x12
	SessionStop    MessageType = 0x13
	SessionStopped MessageType = 0x14
	SessionMute    MessageType = 0x15
	AudioIn        MessageType = 0x20
	AudioOut       MessageType = 0x21
	EngineEvent    MessageType = 0x30
	Error          MessageType = 0x31
)

type Frame struct {
	Version   uint8
	Type      MessageType
	Flags     uint16
	RequestID uint32
	SessionID uint32
	Payload   []byte
}

func maxPayload(messageType MessageType) uint32 {
	if messageType == AudioIn || messageType == AudioOut {
		return MaxAudioBytes
	}
	return MaxControlBytes
}

func validType(messageType MessageType) bool {
	switch messageType {
	case Hello, HelloAck, Ping, Pong, Shutdown,
		SessionStart, SessionReady, SessionUpdate, SessionStop, SessionStopped, SessionMute,
		AudioIn, AudioOut, EngineEvent, Error:
		return true
	default:
		return false
	}
}

func Encode(frame Frame) ([]byte, error) {
	if frame.Version != Version {
		return nil, fmt.Errorf("unsupported IPC version %d", frame.Version)
	}
	if !validType(frame.Type) {
		return nil, fmt.Errorf("unknown IPC message type %d", frame.Type)
	}
	if frame.Flags != 0 {
		return nil, fmt.Errorf("unsupported IPC flags %d", frame.Flags)
	}
	if uint64(len(frame.Payload)) > uint64(maxPayload(frame.Type)) {
		return nil, errors.New("IPC payload exceeds configured limit")
	}
	if (frame.Type == AudioIn || frame.Type == AudioOut) && len(frame.Payload) != AudioBytes {
		return nil, fmt.Errorf("audio payload must be exactly %d bytes", AudioBytes)
	}

	out := make([]byte, HeaderBytes+len(frame.Payload))
	copy(out[:4], Magic)
	out[4] = frame.Version
	out[5] = byte(frame.Type)
	binary.BigEndian.PutUint16(out[6:8], frame.Flags)
	binary.BigEndian.PutUint32(out[8:12], frame.RequestID)
	binary.BigEndian.PutUint32(out[12:16], frame.SessionID)
	binary.BigEndian.PutUint32(out[16:20], uint32(len(frame.Payload)))
	copy(out[HeaderBytes:], frame.Payload)
	return out, nil
}

// EncodeEncodedAudioPayload serializes an encoded MLow frame for AUDIO_OUT.
// The IPC format is fixed-size: sequence (big-endian), payload length
// (big-endian), then the MLow payload padded to the remaining bytes.
func EncodeEncodedAudioPayload(sequence uint32, payload []byte) ([]byte, error) {
	if len(payload) == 0 {
		return nil, ErrInvalidAudioFrame
	}
	if len(payload) > AudioBytes-AudioSequenceBytes-4 {
		return nil, ErrInvalidAudioFrame
	}

	out := make([]byte, AudioBytes)
	binary.BigEndian.PutUint32(out[:AudioSequenceBytes], sequence)
	binary.BigEndian.PutUint32(out[AudioSequenceBytes:AudioSequenceBytes+4], uint32(len(payload)))
	copy(out[AudioSequenceBytes+4:], payload)
	return out, nil
}

func ReadFrame(reader io.Reader) (Frame, error) {
	var header [HeaderBytes]byte
	if _, err := io.ReadFull(reader, header[:]); err != nil {
		return Frame{}, err
	}
	if string(header[:4]) != Magic {
		return Frame{}, errors.New("invalid IPC frame magic")
	}
	if header[4] != Version {
		return Frame{}, fmt.Errorf("unsupported IPC protocol version %d", header[4])
	}

	messageType := MessageType(header[5])
	if !validType(messageType) {
		return Frame{}, fmt.Errorf("unknown IPC message type %d", messageType)
	}
	flags := binary.BigEndian.Uint16(header[6:8])
	if flags != 0 {
		return Frame{}, fmt.Errorf("unsupported IPC flags %d", flags)
	}
	payloadLength := binary.BigEndian.Uint32(header[16:20])
	if payloadLength > maxPayload(messageType) {
		return Frame{}, errors.New("IPC payload exceeds configured limit")
	}
	if (messageType == AudioIn || messageType == AudioOut) && payloadLength != AudioBytes {
		return Frame{}, fmt.Errorf("audio payload must be exactly %d bytes", AudioBytes)
	}

	payload := make([]byte, int(payloadLength))
	if _, err := io.ReadFull(reader, payload); err != nil {
		return Frame{}, err
	}
	return Frame{
		Version:   header[4],
		Type:      messageType,
		Flags:     flags,
		RequestID: binary.BigEndian.Uint32(header[8:12]),
		SessionID: binary.BigEndian.Uint32(header[12:16]),
		Payload:   payload,
	}, nil
}

func WriteFrame(writer io.Writer, frame Frame) error {
	encoded, err := Encode(frame)
	if err != nil {
		return err
	}
	for len(encoded) > 0 {
		written, writeErr := writer.Write(encoded)
		if writeErr != nil {
			return writeErr
		}
		if written == 0 {
			return io.ErrShortWrite
		}
		encoded = encoded[written:]
	}
	return nil
}
