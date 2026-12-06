package media

import (
	"errors"
	"fmt"
	"sync"

	"github.com/Kamzy-yaw/zys-baileys/zysvoip-engine/internal/media/mlow"
)

const (
	AudioSampleRate = 16000
	AudioChannels   = 1
	AudioFrameSize  = 960
	AudioFrameMS    = 60
)

var (
	ErrInvalidPCMFrame = errors.New("invalid PCM frame size")
	ErrEmptyPayload    = errors.New("empty MLow payload")
	ErrInvalidDecoded  = errors.New("MLow decoder returned invalid frame size")
)

// CodecEncoder owns one stateful MLow encoder.
// Do not share an instance between independent sessions.
type CodecEncoder struct {
	mu    sync.Mutex
	codec *mlow.MlowEncoder
}

func NewCodecEncoder(opts ...mlow.Option) *CodecEncoder {
	return &CodecEncoder{
		codec: mlow.NewMlowEncoder(opts...),
	}
}

func (e *CodecEncoder) Encode(pcm []float32) ([]byte, error) {
	if len(pcm) != AudioFrameSize {
		return nil, fmt.Errorf(
			"%w: got %d samples, want %d",
			ErrInvalidPCMFrame,
			len(pcm),
			AudioFrameSize,
		)
	}

	e.mu.Lock()
	defer e.mu.Unlock()

	payload, err := e.codec.Encode(pcm)
	if err != nil {
		return nil, fmt.Errorf("MLow encode: %w", err)
	}
	if len(payload) == 0 {
		return nil, errors.New("MLow encoder returned empty payload")
	}

	return payload, nil
}

func (e *CodecEncoder) Reset() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.codec.Reset()
}

// CodecDecoder owns one stateful MLow decoder.
// Do not share an instance between independent sessions.
type CodecDecoder struct {
	mu    sync.Mutex
	codec *mlow.MlowDecoder
}

func NewCodecDecoder(opts ...mlow.Option) *CodecDecoder {
	return &CodecDecoder{
		codec: mlow.NewMlowDecoder(opts...),
	}
}

func (d *CodecDecoder) Decode(payload []byte) ([]float32, error) {
	if len(payload) == 0 {
		return nil, ErrEmptyPayload
	}

	d.mu.Lock()
	defer d.mu.Unlock()

	pcm := d.codec.Decode(payload)
	if len(pcm) != AudioFrameSize {
		return nil, fmt.Errorf(
			"%w: got %d samples, want %d",
			ErrInvalidDecoded,
			len(pcm),
			AudioFrameSize,
		)
	}

	return pcm, nil
}

func (d *CodecDecoder) Reset() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.codec.Reset()
}
