package main

import (
	"context"
	"io"
	"sync"

	"github.com/Kamzy-yaw/zys-baileys/zysvoip-engine/internal/ipc"
	"github.com/Kamzy-yaw/zys-baileys/zysvoip-engine/internal/media"
)

type ipcAudioSink struct {
	output    io.Writer
	sessionID uint32
}

func (s *ipcAudioSink) WriteAudioFrame(
	ctx context.Context,
	frame media.EncodedAudioFrame,
) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	default:
	}

	payload, err := ipc.EncodeEncodedAudioPayload(frame.Sequence, frame.Payload)
	if err != nil {
		return err
	}

	return ipc.WriteFrame(s.output, ipc.Frame{
		Version:   ipc.Version,
		Type:      ipc.AudioOut,
		SessionID: s.sessionID,
		Payload:   payload,
	})
}

type sessionRuntime struct {
	media  *media.MediaSession
	worker *media.AudioWorker

	closeOnce sync.Once
	closeErr  error
}

func newSessionRuntime(
	sink media.AudioFrameSink,
) (*sessionRuntime, error) {
	mediaSession := media.NewMediaSession()

	runtime := &sessionRuntime{
		media: mediaSession,
	}

	// Worker hanya dijalankan jika transport sink sudah tersedia.
	if sink != nil {
		worker, err := media.StartAudioWorker(
			context.Background(),
			mediaSession,
			sink,
		)
		if err != nil {
			mediaSession.Close()
			return nil, err
		}

		runtime.worker = worker
	}

	return runtime, nil
}

// Close menghentikan worker sebelum menutup codec dan queue.
func (r *sessionRuntime) Close() error {
	r.closeOnce.Do(func() {
		if r.worker != nil {
			r.closeErr = r.worker.Stop()
		}

		r.media.Close()
	})

	return r.closeErr
}

type sessionRegistry struct {
	mu       sync.RWMutex
	sessions map[uint32]*sessionRuntime
}

func newSessionRegistry() *sessionRegistry {
	return &sessionRegistry{
		sessions: make(map[uint32]*sessionRuntime),
	}
}

func (r *sessionRegistry) Add(
	id uint32,
	runtime *sessionRuntime,
) {
	r.mu.Lock()
	defer r.mu.Unlock()

	r.sessions[id] = runtime
}

func (r *sessionRegistry) Get(
	id uint32,
) (*sessionRuntime, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()

	runtime, ok := r.sessions[id]
	return runtime, ok
}

// DeleteIfSame prevents old cleanup from deleting a replacement session.
func (r *sessionRegistry) DeleteIfSame(
	id uint32,
	expected *sessionRuntime,
) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if r.sessions[id] == expected {
		delete(r.sessions, id)
	}
}
