package media

import (
	"context"
	"errors"
	"fmt"
	"sync"
)

var (
	ErrNilMediaSession = errors.New("media session is nil")
	ErrNilAudioSink    = errors.New("audio frame sink is nil")
)

// AudioFrameSink receives encoded MLow frames.
// Implementations must respect ctx cancellation.
type AudioFrameSink interface {
	WriteAudioFrame(
		ctx context.Context,
		frame EncodedAudioFrame,
	) error
}

type AudioWorker struct {
	cancel context.CancelFunc
	done   chan struct{}

	mu  sync.Mutex
	err error
}

func StartAudioWorker(
	parent context.Context,
	session *MediaSession,
	sink AudioFrameSink,
) (*AudioWorker, error) {
	if parent == nil {
		return nil, errors.New("parent context is nil")
	}
	if session == nil {
		return nil, ErrNilMediaSession
	}
	if sink == nil {
		return nil, ErrNilAudioSink
	}

	ctx, cancel := context.WithCancel(parent)

	worker := &AudioWorker{
		cancel: cancel,
		done:   make(chan struct{}),
	}

	go worker.run(ctx, session, sink)

	return worker, nil
}

func (w *AudioWorker) run(
	ctx context.Context,
	session *MediaSession,
	sink AudioFrameSink,
) {
	defer close(w.done)

	for {
		frame, ok := session.PopEncodedAudioWait(ctx)
		if !ok {
			return
		}

		if err := sink.WriteAudioFrame(ctx, frame); err != nil {
			if ctx.Err() == nil {
				w.mu.Lock()
				w.err = fmt.Errorf("audio sink failed: %w", err)
				w.mu.Unlock()
			}
			return
		}
	}
}

// Done is closed when the worker exits.
func (w *AudioWorker) Done() <-chan struct{} {
	return w.done
}

// Wait blocks until the worker exits and returns its error, if any.
func (w *AudioWorker) Wait() error {
	<-w.done

	w.mu.Lock()
	defer w.mu.Unlock()

	return w.err
}

// Stop cancels the worker and waits for it to exit.
func (w *AudioWorker) Stop() error {
	w.cancel()
	return w.Wait()
}
