package daemon

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

// Workspace is a registered local repository or directory tracked by the desktop app.
type Workspace struct {
	ID       string    `json:"id"`
	Name     string    `json:"name"`
	Path     string    `json:"path"`
	AddedAt  time.Time `json:"addedAt"`
	LastUsed time.Time `json:"lastUsed"`
	Pinned   bool      `json:"pinned,omitempty"`
	Archived bool      `json:"archived,omitempty"`
}

// WorkspacePatch carries partial updates for a registered workspace.
type WorkspacePatch struct {
	Name     *string `json:"name,omitempty"`
	Pinned   *bool   `json:"pinned,omitempty"`
	Archived *bool   `json:"archived,omitempty"`
}

// WorktreeLink maps a created git worktree directory back to its parent workspace.
type WorktreeLink struct {
	WorkspaceID string    `json:"workspaceId"`
	Branch      string    `json:"branch"`
	BaseBranch  string    `json:"baseBranch,omitempty"`
	Path        string    `json:"path"`
	CreatedAt   time.Time `json:"createdAt"`
	Detached    bool      `json:"detached,omitempty"`
	Prunable    bool      `json:"prunable,omitempty"`
	Legacy      bool      `json:"legacy,omitempty"`
}

// WorktreeTombstone retains minimal parent-workspace and last-branch metadata
// after a worktree is deleted so historical sessions remain grouped and labeled.
type WorktreeTombstone struct {
	WorkspaceID string    `json:"workspaceId"`
	Branch      string    `json:"branch"`
	Path        string    `json:"path"`
	DeletedAt   time.Time `json:"deletedAt"`
}

// UIPrefs stores lightweight desktop preferences outside microPi's CLI settings.json.
type UIPrefs struct {
	Theme           string `json:"theme,omitempty"`           // "system" | "dark" | "light"
	FontSize        int    `json:"fontSize,omitempty"`        // 12..18
	ChatWidth       string `json:"chatWidth,omitempty"`       // "compact" | "wide" | "xwide" | "full"
	Notifications   *bool  `json:"notifications,omitempty"`   // default true
	SidebarHidden   *bool  `json:"sidebarHidden,omitempty"`   // default false
	RightPanelOpen  *bool  `json:"rightPanelOpen,omitempty"`  // default true
	RightPanelWidth int    `json:"rightPanelWidth,omitempty"` // default 440
	TerminalOpen    *bool  `json:"terminalOpen,omitempty"`    // default false
	TerminalHeight  int    `json:"terminalHeight,omitempty"`  // default 220
}

// AppState is the persisted sidecar state stored under ~/.micropi/app/state.json.
type AppState struct {
	Workspaces         []Workspace         `json:"workspaces"`
	Worktrees          []WorktreeLink      `json:"worktrees"`
	WorktreeTombstones []WorktreeTombstone `json:"worktreeTombstones,omitempty"`
	PinnedSessions     []string            `json:"pinnedSessions,omitempty"`
	ArchivedSessions   []string            `json:"archivedSessions,omitempty"`
	LastHost           string              `json:"lastHost,omitempty"`
	Prefs              UIPrefs             `json:"prefs"`
}

// StateStore reads and atomically persists AppState.
type StateStore struct {
	mu   sync.RWMutex
	path string
	data AppState
}

// NewStateStore loads existing sidecar state from path or initializes an empty store.
func NewStateStore(path string) (*StateStore, error) {
	s := &StateStore{
		path: path,
		data: AppState{
			Workspaces:         []Workspace{},
			Worktrees:          []WorktreeLink{},
			WorktreeTombstones: []WorktreeTombstone{},
		},
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return s, nil
		}
		return nil, err
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return s, nil
	}
	if err := json.Unmarshal(raw, &s.data); err != nil {
		return nil, err
	}
	if s.data.Workspaces == nil {
		s.data.Workspaces = []Workspace{}
	}
	if s.data.Worktrees == nil {
		s.data.Worktrees = []WorktreeLink{}
	}
	if s.data.WorktreeTombstones == nil {
		s.data.WorktreeTombstones = []WorktreeTombstone{}
	}
	return s, nil
}

// Snapshot returns a deep copy of the current state.
func (s *StateStore) Snapshot() AppState {
	s.mu.RLock()
	defer s.mu.RUnlock()
	cp := s.data
	cp.Workspaces = slices.Clone(s.data.Workspaces)
	cp.Worktrees = slices.Clone(s.data.Worktrees)
	cp.WorktreeTombstones = slices.Clone(s.data.WorktreeTombstones)
	cp.PinnedSessions = slices.Clone(s.data.PinnedSessions)
	cp.ArchivedSessions = slices.Clone(s.data.ArchivedSessions)
	return cp
}

// AddWorkspace registers dir (deduplicated by cleaned absolute path) and persists state.
func (s *StateStore) AddWorkspace(dir, name string) (Workspace, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return Workspace{}, err
	}
	abs = filepath.Clean(abs)
	info, err := os.Stat(abs)
	if err != nil {
		return Workspace{}, err
	}
	if !info.IsDir() {
		return Workspace{}, errors.New("workspace path is not a directory")
	}
	if strings.TrimSpace(name) == "" {
		name = filepath.Base(abs)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UTC()
	for i := range s.data.Workspaces {
		if pathsEqual(s.data.Workspaces[i].Path, abs) {
			s.data.Workspaces[i].LastUsed = now
			s.data.Workspaces[i].Archived = false
			if name != "" {
				s.data.Workspaces[i].Name = name
			}
			ws := s.data.Workspaces[i]
			return ws, s.saveLocked()
		}
	}
	ws := Workspace{
		ID:       uuid.NewString(),
		Name:     name,
		Path:     abs,
		AddedAt:  now,
		LastUsed: now,
	}
	s.data.Workspaces = append(s.data.Workspaces, ws)
	return ws, s.saveLocked()
}

// UpdateWorkspace applies name, pin, or archive changes to a registered workspace.
func (s *StateStore) UpdateWorkspace(id string, patch WorkspacePatch) (Workspace, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.data.Workspaces {
		if s.data.Workspaces[i].ID != id {
			continue
		}
		if patch.Name != nil {
			trimmed := strings.TrimSpace(*patch.Name)
			if trimmed == "" {
				return Workspace{}, true, errors.New("workspace name cannot be empty")
			}
			s.data.Workspaces[i].Name = trimmed
		}
		if patch.Pinned != nil {
			s.data.Workspaces[i].Pinned = *patch.Pinned
			if *patch.Pinned {
				s.data.Workspaces[i].Archived = false
			}
		}
		if patch.Archived != nil {
			s.data.Workspaces[i].Archived = *patch.Archived
			if *patch.Archived {
				s.data.Workspaces[i].Pinned = false
			}
		}
		ws := s.data.Workspaces[i]
		return ws, true, s.saveLocked()
	}
	return Workspace{}, false, nil
}

// RemoveWorkspace unregisters a workspace and its worktree metadata entries.
func (s *StateStore) RemoveWorkspace(id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	before := len(s.data.Workspaces)
	s.data.Workspaces = slices.DeleteFunc(s.data.Workspaces, func(w Workspace) bool {
		return w.ID == id
	})
	if len(s.data.Workspaces) == before {
		return false, nil
	}
	s.data.Worktrees = slices.DeleteFunc(s.data.Worktrees, func(wt WorktreeLink) bool {
		return wt.WorkspaceID == id
	})
	s.data.WorktreeTombstones = slices.DeleteFunc(s.data.WorktreeTombstones, func(t WorktreeTombstone) bool {
		return t.WorkspaceID == id
	})
	return true, s.saveLocked()
}

// GetWorkspace returns a workspace by ID.
func (s *StateStore) GetWorkspace(id string) (Workspace, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, w := range s.data.Workspaces {
		if w.ID == id {
			return w, true
		}
	}
	return Workspace{}, false
}

// UpdateSessionMeta updates the pinned and archived flags for a session ID and persists state.
func (s *StateStore) UpdateSessionMeta(id string, pinned, archived *bool) (bool, bool, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return false, false, errors.New("session id is required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	setMembership := func(list *[]string, present bool) {
		if present {
			if !slices.Contains(*list, id) {
				*list = append(*list, id)
			}
		} else {
			*list = slices.DeleteFunc(*list, func(v string) bool { return v == id })
		}
	}

	if pinned != nil {
		setMembership(&s.data.PinnedSessions, *pinned)
		if *pinned {
			setMembership(&s.data.ArchivedSessions, false)
		}
	}
	if archived != nil {
		setMembership(&s.data.ArchivedSessions, *archived)
		if *archived {
			setMembership(&s.data.PinnedSessions, false)
		}
	}
	isPinned := slices.Contains(s.data.PinnedSessions, id)
	isArchived := slices.Contains(s.data.ArchivedSessions, id)
	return isPinned, isArchived, s.saveLocked()
}

// RemoveSessionMeta removes a deleted session ID from pinned and archived lists.
func (s *StateStore) RemoveSessionMeta(id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	beforePinned := len(s.data.PinnedSessions)
	beforeArchived := len(s.data.ArchivedSessions)
	s.data.PinnedSessions = slices.DeleteFunc(s.data.PinnedSessions, func(v string) bool { return v == id })
	s.data.ArchivedSessions = slices.DeleteFunc(s.data.ArchivedSessions, func(v string) bool { return v == id })
	if len(s.data.PinnedSessions) == beforePinned && len(s.data.ArchivedSessions) == beforeArchived {
		return nil
	}
	return s.saveLocked()
}

// SessionFlags returns lookup sets of pinned and archived session IDs.
func (s *StateStore) SessionFlags() (map[string]bool, map[string]bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	pinned := make(map[string]bool, len(s.data.PinnedSessions))
	for _, id := range s.data.PinnedSessions {
		pinned[id] = true
	}
	archived := make(map[string]bool, len(s.data.ArchivedSessions))
	for _, id := range s.data.ArchivedSessions {
		archived[id] = true
	}
	return pinned, archived
}

// ArchiveSessions marks all given session IDs as archived (removing any pinned flag) in one atomic write.
func (s *StateStore) ArchiveSessions(ids []string) error {
	seen := make(map[string]bool, len(ids))
	cleanIDs := make([]string, 0, len(ids))
	for _, raw := range ids {
		id := strings.TrimSpace(raw)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		cleanIDs = append(cleanIDs, id)
	}
	if len(cleanIDs) == 0 {
		return nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	for _, id := range cleanIDs {
		if !slices.Contains(s.data.ArchivedSessions, id) {
			s.data.ArchivedSessions = append(s.data.ArchivedSessions, id)
		}
	}
	s.data.PinnedSessions = slices.DeleteFunc(s.data.PinnedSessions, func(v string) bool {
		return seen[v]
	})
	return s.saveLocked()
}

// RecordWorktree stores a worktree link for a workspace.
func (s *StateStore) RecordWorktree(link WorktreeLink) error {
	trimmed := strings.TrimSpace(link.Path)
	if trimmed == "" {
		return errors.New("worktree path is required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	link.Path = filepath.Clean(trimmed)
	if link.CreatedAt.IsZero() {
		link.CreatedAt = time.Now().UTC()
	}
	s.data.Worktrees = slices.DeleteFunc(s.data.Worktrees, func(wt WorktreeLink) bool {
		return pathsEqual(wt.Path, link.Path)
	})
	s.data.Worktrees = append(s.data.Worktrees, link)
	return s.saveLocked()
}

// RemoveWorktreeRecord drops a worktree metadata entry by path.
func (s *StateStore) RemoveWorktreeRecord(path string) error {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	clean := filepath.Clean(trimmed)
	s.data.Worktrees = slices.DeleteFunc(s.data.Worktrees, func(wt WorktreeLink) bool {
		return pathsEqual(wt.Path, clean)
	})
	return s.saveLocked()
}

const maxWorktreeTombstones = 200

// RecordWorktreeTombstone stores a deleted-worktree tombstone, deduplicated by canonical path and capped at 200 entries.
func (s *StateStore) RecordWorktreeTombstone(t WorktreeTombstone) error {
	trimmedPath := strings.TrimSpace(t.Path)
	t.WorkspaceID = strings.TrimSpace(t.WorkspaceID)
	if trimmedPath == "" || t.WorkspaceID == "" {
		return errors.New("tombstone workspaceId and path are required")
	}
	t.Path = filepath.Clean(trimmedPath)
	t.Branch = strings.TrimSpace(t.Branch)
	if t.DeletedAt.IsZero() {
		t.DeletedAt = time.Now().UTC()
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	s.data.WorktreeTombstones = slices.DeleteFunc(s.data.WorktreeTombstones, func(existing WorktreeTombstone) bool {
		return pathsEqual(existing.Path, t.Path)
	})
	s.data.WorktreeTombstones = append(s.data.WorktreeTombstones, t)
	if len(s.data.WorktreeTombstones) > maxWorktreeTombstones {
		start := len(s.data.WorktreeTombstones) - maxWorktreeTombstones
		trimmed := make([]WorktreeTombstone, maxWorktreeTombstones)
		copy(trimmed, s.data.WorktreeTombstones[start:])
		s.data.WorktreeTombstones = trimmed
	}
	return s.saveLocked()
}

// canonicalPath normalizes a path to an absolute, cleaned, symlink-resolved path.
// If the leaf path does not exist, it resolves symlinks on the deepest existing ancestor
// and appends the remaining relative segments.
func canonicalPath(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		abs = filepath.Clean(trimmed)
	} else {
		abs = filepath.Clean(abs)
	}
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(resolved)
	}

	cur := abs
	var missing []string
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		missing = append(missing, filepath.Base(cur))
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			slices.Reverse(missing)
			parts := append([]string{resolved}, missing...)
			return filepath.Clean(filepath.Join(parts...))
		}
	}
	return abs
}

// pathsEqual reports whether two non-empty paths refer to the same canonical filesystem location.
func pathsEqual(a, b string) bool {
	if strings.TrimSpace(a) == "" || strings.TrimSpace(b) == "" {
		return false
	}
	return canonicalPath(a) == canonicalPath(b)
}

// UpdatePrefs updates UIPrefs and persists them.
func (s *StateStore) UpdatePrefs(fn func(*UIPrefs)) (UIPrefs, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	fn(&s.data.Prefs)
	return s.data.Prefs, s.saveLocked()
}

func (s *StateStore) saveLocked() error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(s.data, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}
