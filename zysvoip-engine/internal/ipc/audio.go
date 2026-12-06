package ipc

import (
	"encoding/binary"
	"errors"
	"math"
)

const (
	AudioSequenceBytes = 4
	AudioSamples       = 960
	AudioPCMBytes      = AudioSamples * 4
)

var (
	ErrInvalidAudioFrame = errors.New("invalid audio frame")
	ErrInvalidPCMValue   = errors.New("PCM contains NaN or Inf")
)

type AudioFrame struct {
	Sequence uint32
	PCM      []float32
}

// ParseAudioPayload parses sequence + Float32 LE PCM.
func ParseAudioPayload(payload []byte) (AudioFrame, error) {
	if len(payload) != AudioBytes {
		return AudioFrame{}, ErrInvalidAudioFrame
	}

	sequence := binary.BigEndian.Uint32(payload[:AudioSequenceBytes])
	pcm := make([]float32, AudioSamples)

	for i := range pcm {
		offset := AudioSequenceBytes + i*4
		value := math.Float32frombits(
			binary.LittleEndian.Uint32(payload[offset : offset+4]),
		)

		if math.IsNaN(float64(value)) || math.IsInf(float64(value), 0) {
			return AudioFrame{}, ErrInvalidPCMValue
		}

		pcm[i] = value
	}

	return AudioFrame{
		Sequence: sequence,
		PCM:      pcm,
	}, nil
}

// EncodeAudioPayload serializes sequence + Float32 LE PCM.
func EncodeAudioPayload(frame AudioFrame) ([]byte, error) {
	if len(frame.PCM) != AudioSamples {
		return nil, ErrInvalidAudioFrame
	}

	payload := make([]byte, AudioBytes)

	binary.BigEndian.PutUint32(
		payload[:AudioSequenceBytes],
		frame.Sequence,
	)

	for i, sample := range frame.PCM {
		if math.IsNaN(float64(sample)) || math.IsInf(float64(sample), 0) {
			return nil, ErrInvalidPCMValue
		}

		offset := AudioSequenceBytes + i*4
		binary.LittleEndian.PutUint32(
			payload[offset:offset+4],
			math.Float32bits(sample),
		)
	}

	return payload, nil
}
