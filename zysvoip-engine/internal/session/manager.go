package session

import (
	"errors"
	"fmt"
	"sort"
	"sync"
)

var (
	ErrNotFound        = errors.New("session not found")
	ErrAlreadyExists   = errors.New("session ID already exists")
	ErrNotActive       = errors.New("session is not active")
	ErrManagerStopping = errors.New("session manager is shutting down")
)

type State string

const (
	StateControlReady State = "control_ready"
	StateStopping     State = "stopping"
	StateStopped      State = "stopped"
	StateFailed       State = "failed"
)

type Session struct {
	mu       sync.Mutex
	state    State
	stopDone chan struct{}
	stopErr  error
	cleanup  func() error
}

type Manager struct {
	mu           sync.RWMutex
	sessions     map[uint32]*Session
	shuttingDown bool
}

func NewManager() *Manager {
	return &Manager{
		sessions: make(map[uint32]*Session),
	}
}

func (m *Manager) Start(id uint32) error {
	return m.StartWithCleanup(id, nil)
}

// StartWithCleanup registers a session with an optional cleanup callback.
func (m *Manager) StartWithCleanup(id uint32, cleanup func() error) error {
	if id == 0 {
		return ErrNotFound
	}

	if cleanup == nil {
		cleanup = func() error { return nil }
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	if m.shuttingDown {
		return ErrManagerStopping
	}

	if existing, exists := m.sessions[id]; exists {
		existing.mu.Lock()
		state := existing.state
		existing.mu.Unlock()

		// Session yang sudah berhasil dihentikan boleh digantikan.
		if state != StateStopped {
			return ErrAlreadyExists
		}

		delete(m.sessions, id)
	}

	m.sessions[id] = &Session{
		state:    StateControlReady,
		stopDone: make(chan struct{}),
		cleanup:  cleanup,
	}

	return nil
}

func (m *Manager) Update(id uint32) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if s.state != StateControlReady {
		return ErrNotActive
	}

	return nil
}

func (m *Manager) Stop(id uint32) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}

	return s.Stop()
}

func (m *Manager) State(id uint32) (State, error) {
	s, err := m.get(id)
	if err != nil {
		return "", err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	return s.state, nil
}

// StopAll menghentikan semua session dan mencegah session baru dibuat.
func (m *Manager) StopAll() error {
	type sessionEntry struct {
		id      uint32
		session *Session
	}

	m.mu.Lock()
	m.shuttingDown = true

	entries := make([]sessionEntry, 0, len(m.sessions))
	for id, s := range m.sessions {
		entries = append(entries, sessionEntry{
			id:      id,
			session: s,
		})
	}
	m.mu.Unlock()

	// Urutan cleanup deterministik berdasarkan session ID.
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].id < entries[j].id
	})

	var cleanupErrors []error

	for _, entry := range entries {
		if err := entry.session.Stop(); err != nil {
			cleanupErrors = append(cleanupErrors,
				fmt.Errorf("stop session %d: %w", entry.id, err))
		}
	}

	return errors.Join(cleanupErrors...)
}

func (m *Manager) get(id uint32) (*Session, error) {
	m.mu.RLock()
	s, exists := m.sessions[id]
	m.mu.RUnlock()

	if !exists {
		return nil, ErrNotFound
	}

	return s, nil
}

func (s *Session) Stop() error {
	s.mu.Lock()

	switch s.state {
	case StateStopped, StateFailed:
		err := s.stopErr
		s.mu.Unlock()
		return err

	case StateStopping:
		done := s.stopDone
		s.mu.Unlock()

		<-done

		s.mu.Lock()
		err := s.stopErr
		s.mu.Unlock()

		return err

	case StateControlReady:
		s.state = StateStopping

	default:
		s.mu.Unlock()
		return ErrNotActive
	}

	s.mu.Unlock()

	// Cleanup hanya dijalankan oleh pemanggil pertama.
	err := s.cleanup()

	s.mu.Lock()
	s.stopErr = err

	if err != nil {
		s.state = StateFailed
	} else {
		s.state = StateStopped
	}

	close(s.stopDone)
	s.mu.Unlock()

	return err
}
