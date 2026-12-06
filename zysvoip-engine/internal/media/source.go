package media

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"sync"
	"time"
)

var (
	ErrAudioSourceClosed  = errors.New("audio source is closed")
	ErrInvalidAudioFormat = errors.New("invalid PCM audio format")
	ErrInvalidSourceFrame = errors.New("invalid PCM source frame")
)

type PCMSampleFormat string

const PCMSampleFloat32 PCMSampleFormat = "float32"

// PCMFormat describes decoded PCM samples before IPC serialization.
type PCMFormat struct {
	SampleRateHz  int
	Channels      int
	SampleFormat  PCMSampleFormat
	FrameDuration time.Duration
}

func (f PCMFormat) SamplesPerFrame() (int, error) {
	if f.SampleRateHz <= 0 || f.Channels <= 0 || f.FrameDuration <= 0 || f.SampleFormat != PCMSampleFloat32 {
		return 0, ErrInvalidAudioFormat
	}
	frameSamples := int64(f.SampleRateHz) * int64(f.FrameDuration) / int64(time.Second)
	if frameSamples <= 0 || frameSamples*int64(time.Second) != int64(f.SampleRateHz)*int64(f.FrameDuration) {
		return 0, ErrInvalidAudioFormat
	}
	total := frameSamples * int64(f.Channels)
	if total > int64(math.MaxInt) {
		return 0, ErrInvalidAudioFormat
	}
	return int(total), nil
}

// MLowPCMFormat returns the currently implemented codec input profile. This does
// not assert that WhatsApp negotiates this profile for a private call.
func MLowPCMFormat() PCMFormat {
	return PCMFormat{
		SampleRateHz:  16000,
		Channels:      1,
		SampleFormat:  PCMSampleFloat32,
		FrameDuration: 60 * time.Millisecond,
	}
}

type PCMFrame struct {
	Sequence uint32
	Samples  []float32
}

// AudioSource supplies owned, format-described PCM frames. A file decoder can
// implement this interface without coupling the media engine to a file codec.
type AudioSource interface {
	Format() PCMFormat
	ReadFrame(context.Context) (PCMFrame, error)
	Close() error
}

// PCMFrameSource is a bounded source for deterministic test frames and decoded
// PCM adapters. Send blocks when full and honors cancellation.
type PCMFrameSource struct {
	format PCMFormat
	frames chan PCMFrame
	done   chan struct{}
	once   sync.Once
}

func NewPCMFrameSource(format PCMFormat, capacity int) (*PCMFrameSource, error) {
	if _, err := format.SamplesPerFrame(); err != nil {
		return nil, err
	}
	if capacity < 1 {
		return nil, fmt.Errorf("PCM source capacity must be positive")
	}
	return &PCMFrameSource{
		format: format,
		frames: make(chan PCMFrame, capacity),
		done:   make(chan struct{}),
	}, nil
}

func (s *PCMFrameSource) Format() PCMFormat { return s.format }

func (s *PCMFrameSource) Send(ctx context.Context, frame PCMFrame) error {
	if ctx == nil {
		return errors.New("PCM source context is nil")
	}
	want, err := s.format.SamplesPerFrame()
	if err != nil || len(frame.Samples) != want {
		return fmt.Errorf("%w: got %d samples", ErrInvalidSourceFrame, len(frame.Samples))
	}
	owned := append([]float32(nil), frame.Samples...)
	for i, sample := range owned {
		if math.IsNaN(float64(sample)) || math.IsInf(float64(sample), 0) || sample < -1 || sample > 1 {
			return fmt.Errorf("%w: sample %d is outside normalized float32 range", ErrInvalidSourceFrame, i)
		}
	}
	select {
	case <-s.done:
		return ErrAudioSourceClosed
	case <-ctx.Done():
		return ctx.Err()
	case s.frames <- PCMFrame{Sequence: frame.Sequence, Samples: owned}:
		return nil
	}
}

func (s *PCMFrameSource) ReadFrame(ctx context.Context) (PCMFrame, error) {
	if ctx == nil {
		return PCMFrame{}, errors.New("PCM source context is nil")
	}
	select {
	case frame := <-s.frames:
		return frame, nil
	default:
	}
	select {
	case frame := <-s.frames:
		return frame, nil
	case <-ctx.Done():
		return PCMFrame{}, ctx.Err()
	case <-s.done:
		select {
		case frame := <-s.frames:
			return frame, nil
		default:
			return PCMFrame{}, io.EOF
		}
	}
}

func (s *PCMFrameSource) Close() error {
	s.once.Do(func() { close(s.done) })
	return nil
}
