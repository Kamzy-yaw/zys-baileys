package media

import (
	"context"
	"errors"
	"sync"

	"github.com/Kamzy-yaw/zys-baileys/zysvoip-engine/internal/media/mlow"
)

var ErrMediaSessionClosed = errors.New("media session is closed")

// MediaSession owns independent codec state and audio queue for one call.
type MediaSession struct {
	mu      sync.Mutex
	encoder *CodecEncoder
	decoder *CodecDecoder
	queue   *AudioQueue
	closed  bool
	paused  bool
}

// PopEncodedAudioWait waits for the next encoded frame.
// It returns false when the session closes or ctx is cancelled.
func (s *MediaSession) PopEncodedAudioWait(
	ctx context.Context,
) (EncodedAudioFrame, bool) {
	s.mu.Lock()

	if s.closed {
		s.mu.Unlock()
		return EncodedAudioFrame{}, false
	}

	queue := s.queue
	s.mu.Unlock()

	return queue.PopWait(ctx)
}

func NewMediaSession(opts ...mlow.Option) *MediaSession {
	return &MediaSession{
		encoder: NewCodecEncoder(opts...),
		decoder: NewCodecDecoder(opts...),
		queue:   NewAudioQueue(DefaultAudioQueueCapacity),
	}
}

// ProcessAudioIn converts outgoing PCM into an MLow payload.
func (s *MediaSession) ProcessAudioIn(pcm []float32) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.closed {
		return nil, ErrMediaSessionClosed
	}

	return s.encoder.Encode(pcm)
}

// ProcessAudioInQueued encodes PCM and places it in the bounded queue.
// The returned bool indicates whether an older frame was dropped.
func (s *MediaSession) ProcessAudioInQueued(
	sequence uint32,
	pcm []float32,
) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.closed {
		return false, ErrMediaSessionClosed
	}
	if s.paused {
		return false, nil
	}

	payload, err := s.encoder.Encode(pcm)
	if err != nil {
		return false, err
	}

	ok, dropped := s.queue.Push(EncodedAudioFrame{
		Sequence: sequence,
		Payload:  payload,
	})

	if !ok {
		return false, ErrMediaSessionClosed
	}

	return dropped, nil
}

// ProcessPCMFrame validates a source's declared profile before encoding its
// frame. The supported profile describes this codec build, not WhatsApp
// negotiation; callers must supply the profile established for their session.
func (s *MediaSession) ProcessPCMFrame(format PCMFormat, frame PCMFrame) (bool, error) {
	if format != MLowPCMFormat() {
		return false, ErrInvalidAudioFormat
	}
	return s.ProcessAudioInQueued(frame.Sequence, frame.Samples)
}

// PopEncodedAudio returns the oldest encoded frame without blocking.
func (s *MediaSession) PopEncodedAudio() (EncodedAudioFrame, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.closed {
		return EncodedAudioFrame{}, false
	}

	return s.queue.Pop()
}

// ProcessAudioOut converts an incoming MLow payload into PCM.
func (s *MediaSession) ProcessAudioOut(payload []byte) ([]float32, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.closed {
		return nil, ErrMediaSessionClosed
	}

	return s.decoder.Decode(payload)
}

// Reset clears codec state and queued audio while keeping the session active.
func (s *MediaSession) Reset() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.closed {
		return ErrMediaSessionClosed
	}

	s.encoder.Reset()
	s.decoder.Reset()

	s.queue.Clear()

	return nil
}

// Pause drops incoming frames until Resume is called.
func (s *MediaSession) Pause() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrMediaSessionClosed
	}
	s.paused = true
	s.queue.Clear()
	return nil
}

// Resume allows outgoing PCM frames to be encoded again.
func (s *MediaSession) Resume() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrMediaSessionClosed
	}
	s.paused = false
	return nil
}

// Skip discards queued frames without resetting encoder state.
func (s *MediaSession) Skip() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrMediaSessionClosed
	}
	s.queue.Clear()
	return nil
}

// Close releases the logical codec session and its queue.
func (s *MediaSession) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.closed {
		return
	}

	s.queue.Close()
	s.encoder.Reset()
	s.decoder.Reset()
	s.closed = true
}
