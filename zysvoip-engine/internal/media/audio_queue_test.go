package media

import (
	"testing"
)

func TestAudioQueueDropsOldest(t *testing.T) {
	q := NewAudioQueue(3)

	for i := uint32(1); i <= 3; i++ {
		ok, dropped := q.Push(EncodedAudioFrame{
			Sequence: i,
			Payload:  []byte{byte(i)},
		})

		if !ok || dropped {
			t.Fatalf("unexpected push result at sequence %d", i)
		}
	}

	ok, dropped := q.Push(EncodedAudioFrame{
		Sequence: 4,
		Payload:  []byte{4},
	})

	if !ok || !dropped {
		t.Fatal("expected oldest frame to be dropped")
	}

	if q.Len() != 3 {
		t.Fatalf("queue length = %d, want 3", q.Len())
	}

	for expected := uint32(2); expected <= 4; expected++ {
		frame, ok := q.Pop()
		if !ok {
			t.Fatal("expected queued frame")
		}

		if frame.Sequence != expected {
			t.Fatalf("got sequence %d, want %d",
				frame.Sequence, expected)
		}
	}
}

func TestAudioQueueCopiesPayload(t *testing.T) {
	q := NewAudioQueue(2)

	payload := []byte{1, 2, 3}

	q.Push(EncodedAudioFrame{
		Sequence: 1,
		Payload:  payload,
	})

	payload[0] = 99

	frame, ok := q.Pop()
	if !ok {
		t.Fatal("expected frame")
	}

	if frame.Payload[0] != 1 {
		t.Fatal("queue did not copy payload")
	}
}

func TestAudioQueueClose(t *testing.T) {
	q := NewAudioQueue(2)

	q.Push(EncodedAudioFrame{
		Sequence: 1,
		Payload:  []byte{1},
	})

	q.Close()

	if q.Len() != 0 {
		t.Fatal("expected empty queue after close")
	}

	ok, _ := q.Push(EncodedAudioFrame{
		Sequence: 2,
		Payload:  []byte{2},
	})

	if ok {
		t.Fatal("push should fail after close")
	}

	if _, ok := q.Pop(); ok {
		t.Fatal("pop should return empty after close")
	}
}
