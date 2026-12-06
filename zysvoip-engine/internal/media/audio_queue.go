package media

import (
	"context"
	"sync"
)

const DefaultAudioQueueCapacity = 3

type EncodedAudioFrame struct {
	Sequence uint32
	Payload  []byte
}

type AudioQueue struct {
	mu       sync.Mutex
	frames   []EncodedAudioFrame
	capacity int
	closed   bool
	notify   chan struct{}
}

func NewAudioQueue(capacity int) *AudioQueue {
	if capacity <= 0 {
		capacity = DefaultAudioQueueCapacity
	}

	return &AudioQueue{
		frames:   make([]EncodedAudioFrame, 0, capacity),
		capacity: capacity,
		notify:   make(chan struct{}, 1),
	}
}

func (q *AudioQueue) signal() {
	select {
	case q.notify <- struct{}{}:
	default:
	}
}

// Push adds a frame and drops the oldest frame when full.
func (q *AudioQueue) Push(frame EncodedAudioFrame) (bool, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()

	if q.closed {
		return false, false
	}

	frame.Payload = append([]byte(nil), frame.Payload...)

	dropped := false
	if len(q.frames) >= q.capacity {
		q.frames[0] = EncodedAudioFrame{}
		q.frames = q.frames[1:]
		dropped = true
	}

	q.frames = append(q.frames, frame)
	q.signal()

	return true, dropped
}

func (q *AudioQueue) popLocked() (EncodedAudioFrame, bool) {
	if len(q.frames) == 0 {
		return EncodedAudioFrame{}, false
	}

	frame := q.frames[0]
	q.frames[0] = EncodedAudioFrame{}
	q.frames = q.frames[1:]

	return frame, true
}

// Pop returns the oldest frame without blocking.
func (q *AudioQueue) Pop() (EncodedAudioFrame, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()

	return q.popLocked()
}

// PopWait blocks until a frame arrives, the queue closes, or ctx is cancelled.
func (q *AudioQueue) PopWait(ctx context.Context) (EncodedAudioFrame, bool) {
	for {
		if ctx.Err() != nil {
			return EncodedAudioFrame{}, false
		}

		q.mu.Lock()

		if frame, ok := q.popLocked(); ok {
			q.mu.Unlock()
			return frame, true
		}

		closed := q.closed
		q.mu.Unlock()

		if closed {
			return EncodedAudioFrame{}, false
		}

		select {
		case <-ctx.Done():
			return EncodedAudioFrame{}, false
		case <-q.notify:
		}
	}
}

func (q *AudioQueue) Len() int {
	q.mu.Lock()
	defer q.mu.Unlock()

	return len(q.frames)
}

// Clear discards queued frames without closing the queue.
// Waiting consumers remain active.
func (q *AudioQueue) Clear() {
	q.mu.Lock()
	defer q.mu.Unlock()

	q.frames = nil
	q.signal()
}

func (q *AudioQueue) Close() {
	q.mu.Lock()
	defer q.mu.Unlock()

	if q.closed {
		return
	}

	q.closed = true
	q.frames = nil
	q.signal()
}
