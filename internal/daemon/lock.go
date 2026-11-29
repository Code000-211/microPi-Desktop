package daemon

import (
	"os"
	"path/filepath"
	"sync"

	"github.com/gofrs/flock"
)

// SessionLocker acquires non-blocking advisory flock locks beside session JSONL files
// so a session currently open in the upi CLI or another daemon opens read-only instead
// of risking interleaved writes.
type SessionLocker struct {
	mu    sync.Mutex
	locks map[string]*flock.Flock
}

// NewSessionLocker constructs an empty SessionLocker.
func NewSessionLocker() *SessionLocker {
	return &SessionLocker{locks: make(map[string]*flock.Flock)}
}

// LockPath returns the sidecar advisory lock path for a session JSONL file.
func LockPath(sessionPath string) string {
	return filepath.Clean(sessionPath) + ".lock"
}

// TryAcquire attempts a non-blocking exclusive advisory lock for sessionPath.
// Returns true if this daemon now holds the write lock, or false when another process holds it.
func (l *SessionLocker) TryAcquire(sessionPath string) (bool, error) {
	key := filepath.Clean(sessionPath)
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, already := l.locks[key]; already {
		return true, nil
	}
	lockPath := LockPath(key)
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o700); err != nil {
		return false, err
	}
	fl := flock.New(lockPath)
	ok, err := fl.TryLock()
	if err != nil {
		return false, err
	}
	if !ok {
		return false, nil
	}
	l.locks[key] = fl
	return true, nil
}

// Release releases the advisory lock held for sessionPath, if any.
func (l *SessionLocker) Release(sessionPath string) {
	key := filepath.Clean(sessionPath)
	l.mu.Lock()
	fl, ok := l.locks[key]
	if ok {
		delete(l.locks, key)
	}
	l.mu.Unlock()
	if ok {
		_ = fl.Unlock()
	}
}

// Close releases every lock held by this daemon.
func (l *SessionLocker) Close() {
	l.mu.Lock()
	locks := l.locks
	l.locks = make(map[string]*flock.Flock)
	l.mu.Unlock()
	for _, fl := range locks {
		_ = fl.Unlock()
	}
}
