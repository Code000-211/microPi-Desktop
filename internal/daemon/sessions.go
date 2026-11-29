package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/MichaelKinsy/PiG/agent"
	"github.com/MichaelKinsy/PiG/ai"
	"github.com/MichaelKinsy/PiG/coding"
	"github.com/MichaelKinsy/PiG/coding/extension"
	"github.com/fsnotify/fsnotify"
	"github.com/gorilla/websocket"
)

// SessionSummary describes a persisted or active session returned by GET /api/sessions.
type SessionSummary struct {
	ID           string    `json:"id"`
	Path         string    `json:"path"`
	CWD          string    `json:"cwd"`
	Name         string    `json:"name,omitempty"`
	FirstMessage string    `json:"firstMessage,omitempty"`
	MessageCount int       `json:"messageCount"`
	Created      time.Time `json:"created"`
	Modified     time.Time `json:"modified"`
	Active       bool      `json:"active"`
	Running      bool      `json:"running"`
	ReadOnly     bool      `json:"readOnly"`
}

// wsEnvelope is the JSON wire shape emitted on WS /ws/sessions/:id.
type wsEnvelope struct {
	Type    string `json:"type"`
	Payload any    `json:"payload,omitempty"`
}

type wsSubscriber struct {
	ch chan []byte
}

// managedSession owns either a live writable coding.Session or a read-only JSONL viewer
// (when the upi CLI holds the advisory lock on the session file).
type managedSession struct {
	id       string
	path     string
	cwd      string
	readOnly bool

	services *coding.AgentSessionServices
	sess     *coding.Session
	ui       *WebUIContext

	mu          sync.Mutex
	running     bool
	subscribers map[*wsSubscriber]struct{}
	unsubAgent  func()
	unsubJobs   func()
	stopWatch   context.CancelFunc
	closed      bool
}

func newManagedSession(id, path, cwd string, readOnly bool) *managedSession {
	ms := &managedSession{
		id:          id,
		path:        path,
		cwd:         cwd,
		readOnly:    readOnly,
		subscribers: make(map[*wsSubscriber]struct{}),
	}
	ms.ui = NewWebUIContext(ms.broadcast)
	return ms
}

func (m *managedSession) broadcast(msgType string, payload any) {
	raw, err := json.Marshal(wsEnvelope{Type: msgType, Payload: payload})
	if err != nil {
		return
	}
	m.mu.Lock()
	for sub := range m.subscribers {
		select {
		case sub.ch <- raw:
		default:
			// Slow subscriber drops delta; full state can always be reloaded via REST.
		}
	}
	m.mu.Unlock()
}

func (m *managedSession) addSubscriber() *wsSubscriber {
	sub := &wsSubscriber{ch: make(chan []byte, 128)}
	m.mu.Lock()
	m.subscribers[sub] = struct{}{}
	m.mu.Unlock()
	return sub
}

func (m *managedSession) removeSubscriber(sub *wsSubscriber) {
	m.mu.Lock()
	if _, ok := m.subscribers[sub]; ok {
		delete(m.subscribers, sub)
		close(sub.ch)
	}
	m.mu.Unlock()
}

func (m *managedSession) startPumps() {
	if m.sess == nil {
		return
	}
	m.unsubAgent = m.sess.Subscribe(func(ev agent.AgentEvent) {
		switch ev.(type) {
		case agent.AgentStartEvent:
			m.mu.Lock()
			m.running = true
			m.mu.Unlock()
		case agent.AgentEndEvent, agent.AgentSettledEvent:
			m.mu.Lock()
			m.running = false
			m.mu.Unlock()
		}
		if encoded := encodeAgentEvent(ev); encoded != nil {
			m.broadcast("agent_event", encoded)
		}
	})
	m.unsubJobs = m.sess.SubscribeJobs(func(eventType string, job coding.JobSnapshot) {
		m.broadcast("job_event", map[string]any{"event": eventType, "job": job})
	})
}

func encodeAgentEvent(ev agent.AgentEvent) map[string]any {
	switch e := ev.(type) {
	case agent.AgentStartEvent:
		return map[string]any{"type": "agent_start"}
	case agent.AgentEndEvent:
		return map[string]any{"type": "agent_end", "willRetry": e.WillRetry}
	case agent.AgentSettledEvent:
		return map[string]any{"type": "agent_settled", "aborted": e.Aborted}
	case agent.TurnStartEvent:
		return map[string]any{"type": "turn_start"}
	case agent.TurnEndEvent:
		return map[string]any{"type": "turn_end", "message": e.Message, "toolResults": e.ToolResults}
	case agent.MessageStartEvent:
		return map[string]any{"type": "message_start", "message": e.Message}
	case agent.MessageUpdateEvent:
		delta := encodeAssistantEvent(e.AssistantMessageEvent)
		if delta == nil {
			return nil
		}
		return map[string]any{"type": "message_update", "assistantMessageEvent": delta}
	case agent.MessageEndEvent:
		return map[string]any{"type": "message_end", "message": e.Message}
	case agent.ToolExecutionStartEvent:
		return map[string]any{
			"type":       "tool_execution_start",
			"toolCallId": e.ToolCallID,
			"toolName":   e.ToolName,
			"toolLabel":  e.ToolLabel,
			"args":       e.Args,
		}
	case agent.ToolExecutionUpdateEvent:
		return map[string]any{
			"type":          "tool_execution_update",
			"toolCallId":    e.ToolCallID,
			"toolName":      e.ToolName,
			"partialResult": e.PartialResult,
		}
	case agent.ToolExecutionEndEvent:
		return map[string]any{
			"type":       "tool_execution_end",
			"toolCallId": e.ToolCallID,
			"toolName":   e.ToolName,
			"result":     e.Result,
			"isError":    e.IsError,
			"durationMs": e.DurationMs,
		}
	case agent.CompactionStartEvent:
		return map[string]any{"type": "compaction_start", "reason": e.Reason}
	case agent.CompactionEndEvent:
		return map[string]any{
			"type":                 "compaction_end",
			"reason":               e.Reason,
			"aborted":              e.Aborted,
			"errorMessage":         e.ErrorMessage,
			"tokensBefore":         e.TokensBefore,
			"estimatedTokensAfter": e.EstimatedTokensAfter,
		}
	case agent.AutoRetryStartEvent:
		return map[string]any{
			"type":         "auto_retry_start",
			"attempt":      e.Attempt,
			"maxAttempts":  e.MaxAttempts,
			"delayMs":      e.DelayMs,
			"errorMessage": e.ErrorMessage,
		}
	case agent.AutoRetryEndEvent:
		return map[string]any{
			"type":       "auto_retry_end",
			"success":    e.Success,
			"attempt":    e.Attempt,
			"finalError": e.FinalError,
		}
	case agent.QueueUpdateEvent:
		return map[string]any{"type": "queue_update", "steering": e.Steering, "followUp": e.FollowUp}
	case agent.SessionInfoChangedEvent:
		return map[string]any{"type": "session_info_changed", "name": e.Name}
	case agent.ThinkingLevelChangedEvent:
		return map[string]any{"type": "thinking_level_changed", "level": e.Level}
	case agent.BashExecutionUpdateEvent:
		return map[string]any{"type": "bash_execution_update", "id": e.ID, "delta": e.Delta}
	default:
		return nil
	}
}

func encodeAssistantEvent(ev ai.AssistantMessageEvent) map[string]any {
	switch e := ev.(type) {
	case ai.StartEvent:
		return map[string]any{"type": ai.EventStart}
	case ai.TextStartEvent:
		return map[string]any{"type": ai.EventTextStart, "contentIndex": e.ContentIndex}
	case ai.TextDeltaEvent:
		return map[string]any{"type": ai.EventTextDelta, "contentIndex": e.ContentIndex, "delta": e.Delta}
	case ai.TextEndEvent:
		return map[string]any{"type": ai.EventTextEnd, "contentIndex": e.ContentIndex, "content": e.Content}
	case ai.ThinkingStartEvent:
		return map[string]any{"type": ai.EventThinkingStart, "contentIndex": e.ContentIndex}
	case ai.ThinkingDeltaEvent:
		return map[string]any{"type": ai.EventThinkingDelta, "contentIndex": e.ContentIndex, "delta": e.Delta}
	case ai.ThinkingEndEvent:
		return map[string]any{"type": ai.EventThinkingEnd, "contentIndex": e.ContentIndex, "content": e.Content}
	case ai.ToolCallStartEvent:
		return map[string]any{"type": ai.EventToolCallStart, "contentIndex": e.ContentIndex}
	case ai.ToolCallDeltaEvent:
		return map[string]any{"type": ai.EventToolCallDelta, "contentIndex": e.ContentIndex, "delta": e.Delta}
	case ai.ToolCallEndEvent:
		return map[string]any{"type": ai.EventToolCallEnd, "contentIndex": e.ContentIndex, "toolCall": e.ToolCall}
	default:
		return nil
	}
}

func (m *managedSession) startReadOnlyTail() {
	if m.path == "" {
		return
	}
	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		return
	}
	dir := filepath.Dir(m.path)
	if err := watcher.Add(dir); err != nil {
		_ = watcher.Close()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.stopWatch = cancel
	target := filepath.Clean(m.path)
	go func() {
		defer func() { _ = watcher.Close() }()
		for {
			select {
			case <-ctx.Done():
				return
			case ev, ok := <-watcher.Events:
				if !ok {
					return
				}
				if filepath.Clean(ev.Name) == target && (ev.Op&(fsnotify.Write|fsnotify.Create) != 0) {
					m.broadcast("readonly_updated", map[string]string{"path": m.path})
				}
			case <-watcher.Errors:
			}
		}
	}()
}

func (m *managedSession) close(locker *SessionLocker) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	unsubAgent := m.unsubAgent
	unsubJobs := m.unsubJobs
	stopWatch := m.stopWatch
	m.mu.Unlock()

	if stopWatch != nil {
		stopWatch()
	}
	if unsubAgent != nil {
		unsubAgent()
	}
	if unsubJobs != nil {
		unsubJobs()
	}
	if m.ui != nil {
		m.ui.CancelAll()
	}
	if m.sess != nil {
		_ = m.sess.Close()
	}
	if m.services != nil {
		m.services.Close()
	}
	if !m.readOnly && m.path != "" && locker != nil {
		locker.Release(m.path)
	}
}

func (m *managedSession) detailPayload() map[string]any {
	m.mu.Lock()
	running := m.running
	m.mu.Unlock()

	out := map[string]any{
		"id":       m.id,
		"path":     m.path,
		"cwd":      m.cwd,
		"readOnly": m.readOnly,
		"running":  running,
		"ui":       m.ui.Snapshot(),
	}
	if m.sess != nil {
		out["name"] = m.sess.SessionName()
		out["messages"] = m.sess.Messages()
		out["stats"] = m.sess.GetSessionStats()
		out["contextUsage"] = m.sess.ContextUsage()
		out["thinkingLevel"] = m.sess.ThinkingLevel()
		out["availableThinkingLevels"] = m.sess.AvailableThinkingLevels()
		out["jobs"] = m.sess.JobsSnapshot()
		out["checksEnabled"] = m.sess.ChecksEnabled()
		out["checksBusy"] = m.sess.ChecksBusy()
		if model := m.sess.Model(); model != nil {
			out["model"] = map[string]any{"provider": model.ProviderID(), "id": model.ID, "name": model.DisplayName}
		}
		return out
	}
	if m.path != "" {
		if sm, err := coding.LoadSessionFile(m.path); err == nil {
			out["name"] = sm.GetSessionName()
			out["messages"] = sm.BuildSessionContext().Messages
		}
	}
	return out
}

type sessionsDirFingerprint struct {
	files    int
	totalSz  int64
	maxMtime int64
	hash     uint64
}

func computeSessionsFingerprint(agentDir string) sessionsDirFingerprint {
	root := filepath.Join(agentDir, "sessions")
	dirs, err := os.ReadDir(root)
	if err != nil {
		return sessionsDirFingerprint{}
	}
	h := fnv.New64a()
	var fp sessionsDirFingerprint
	var scratch [8]byte
	writeUint64 := func(v uint64) {
		scratch[0] = byte(v)
		scratch[1] = byte(v >> 8)
		scratch[2] = byte(v >> 16)
		scratch[3] = byte(v >> 24)
		scratch[4] = byte(v >> 32)
		scratch[5] = byte(v >> 40)
		scratch[6] = byte(v >> 48)
		scratch[7] = byte(v >> 56)
		_, _ = h.Write(scratch[:])
	}
	for _, d := range dirs {
		subDir := filepath.Join(root, d.Name())
		subInfo, statErr := os.Stat(subDir)
		if statErr != nil || !subInfo.IsDir() {
			continue
		}
		entries, readErr := os.ReadDir(subDir)
		if readErr != nil {
			continue
		}
		for _, entry := range entries {
			name := entry.Name()
			if entry.IsDir() || !strings.HasSuffix(name, ".jsonl") {
				continue
			}
			info, infoErr := entry.Info()
			if infoErr != nil {
				continue
			}
			fp.files++
			sz := info.Size()
			mt := info.ModTime().UnixNano()
			fp.totalSz += sz
			if mt > fp.maxMtime {
				fp.maxMtime = mt
			}
			_, _ = h.Write([]byte(d.Name()))
			_, _ = h.Write([]byte{'/'})
			_, _ = h.Write([]byte(name))
			writeUint64(uint64(sz))
			writeUint64(uint64(mt))
		}
	}
	fp.hash = h.Sum64()
	return fp
}

// SessionHub coordinates all open coding.Session instances inside upi-daemon.
type SessionHub struct {
	agentDir string
	locker   *SessionLocker

	mu         sync.RWMutex
	byID       map[string]*managedSession
	pathToID   map[string]string
	idToPath   map[string]string
	listFP     sessionsDirFingerprint
	listCached []coding.SessionInfo
	listValid  bool
}

// NewSessionHub creates an empty SessionHub sharing agentDir and locker.
func NewSessionHub(agentDir string, locker *SessionLocker) *SessionHub {
	return &SessionHub{
		agentDir: agentDir,
		locker:   locker,
		byID:     make(map[string]*managedSession),
		pathToID: make(map[string]string),
		idToPath: make(map[string]string),
	}
}

func (h *SessionHub) listAllCached() ([]coding.SessionInfo, error) {
	fp := computeSessionsFingerprint(h.agentDir)
	h.mu.RLock()
	if h.listValid && h.listFP == fp {
		cached := h.listCached
		h.mu.RUnlock()
		return cached, nil
	}
	h.mu.RUnlock()

	infos, err := coding.ListAllSessions(h.agentDir)
	if err != nil {
		return nil, err
	}
	h.mu.Lock()
	h.listFP = fp
	h.listCached = infos
	h.listValid = true
	for _, info := range infos {
		if info.ID != "" && info.Path != "" {
			h.idToPath[info.ID] = filepath.Clean(info.Path)
		}
	}
	h.mu.Unlock()
	return infos, nil
}

// List returns persisted sessions across agentDir (or filtered to cwd) merged with live status.
func (h *SessionHub) List(cwd string) ([]SessionSummary, error) {
	var (
		infos []coding.SessionInfo
		err   error
	)
	if cwd != "" {
		infos, err = coding.ListSessionsForCWD(cwd, h.agentDir)
		if err == nil {
			h.mu.Lock()
			for _, info := range infos {
				if info.ID != "" && info.Path != "" {
					h.idToPath[info.ID] = filepath.Clean(info.Path)
				}
			}
			h.mu.Unlock()
		}
	} else {
		infos, err = h.listAllCached()
	}
	if err != nil {
		return nil, err
	}

	h.mu.RLock()
	activeByPath := make(map[string]*managedSession, len(h.byID))
	for _, ms := range h.byID {
		if ms.path != "" {
			activeByPath[filepath.Clean(ms.path)] = ms
		}
	}
	h.mu.RUnlock()

	out := make([]SessionSummary, 0, len(infos))
	seen := make(map[string]bool, len(infos))
	for _, info := range infos {
		cleanPath := filepath.Clean(info.Path)
		seen[cleanPath] = true
		sum := SessionSummary{
			ID:           info.ID,
			Path:         info.Path,
			CWD:          info.CWD,
			Name:         info.Name,
			FirstMessage: info.FirstMessage,
			MessageCount: info.MessageCount,
			Created:      info.Created,
			Modified:     info.Modified,
		}
		if ms, ok := activeByPath[cleanPath]; ok {
			ms.mu.Lock()
			sum.Active = true
			sum.Running = ms.running
			sum.ReadOnly = ms.readOnly
			ms.mu.Unlock()
		}
		out = append(out, sum)
	}
	return out, nil
}

// Create starts a brand-new persisted coding.Session in cwd.
func (h *SessionHub) Create(ctx context.Context, cwd string) (*managedSession, error) {
	if cwd == "" {
		return nil, errors.New("cwd is required")
	}
	svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{
		CWD:      cwd,
		AgentDir: h.agentDir,
	})
	if err != nil {
		return nil, err
	}
	sm, err := coding.SessionManagerFor(svcs, coding.SessionStartOptions{})
	if err != nil {
		svcs.Close()
		return nil, err
	}
	path := sm.Path()
	if path != "" {
		locked, err := h.locker.TryAcquire(path)
		if err != nil || !locked {
			svcs.Close()
			return nil, errors.New("could not lock new session file")
		}
	}
	res, err := coding.CreateAgentSessionFromServices(coding.CreateAgentSessionFromServicesOptions{
		Services:       svcs,
		SessionManager: sm,
	})
	if err != nil {
		if path != "" {
			h.locker.Release(path)
		}
		svcs.Close()
		return nil, err
	}
	ms := newManagedSession(res.Session.ID(), path, res.Session.CWD(), false)
	ms.services = svcs
	ms.sess = res.Session
	_ = res.Session.BindExtensions(ctx, coding.ExtensionBindings{
		UIContext: ms.ui,
		Mode:      extension.ModeRPC,
	})
	ms.startPumps()

	h.mu.Lock()
	h.byID[ms.id] = ms
	if path != "" {
		cleanPath := filepath.Clean(path)
		h.pathToID[cleanPath] = ms.id
		h.idToPath[ms.id] = cleanPath
	}
	h.listValid = false
	h.mu.Unlock()
	return ms, nil
}

// Open resumes an existing session JSONL by path or ID. When another process (such as upi CLI)
// holds the advisory flock, the session opens read-only with fsnotify live-tailing.
func (h *SessionHub) Open(ctx context.Context, pathOrID string) (*managedSession, error) {
	h.mu.RLock()
	if ms, ok := h.byID[pathOrID]; ok {
		h.mu.RUnlock()
		return ms, nil
	}
	if id, ok := h.pathToID[filepath.Clean(pathOrID)]; ok {
		if ms, ok := h.byID[id]; ok {
			h.mu.RUnlock()
			return ms, nil
		}
	}
	indexedPath := h.idToPath[pathOrID]
	h.mu.RUnlock()

	sessionPath := pathOrID
	if _, err := os.Stat(sessionPath); err != nil {
		if indexedPath != "" {
			if _, idxErr := os.Stat(indexedPath); idxErr == nil {
				sessionPath = indexedPath
			}
		}
		if sessionPath == pathOrID {
			// Resolve session ID via cached summary scan (also populates idToPath).
			all, listErr := h.listAllCached()
			if listErr != nil {
				return nil, fmt.Errorf("session %q not found", pathOrID)
			}
			found := ""
			for _, info := range all {
				if info.ID == pathOrID {
					found = info.Path
					break
				}
			}
			if found == "" {
				return nil, fmt.Errorf("session %q not found", pathOrID)
			}
			sessionPath = found
		}
	}

	sm, err := coding.LoadSessionFile(sessionPath)
	if err != nil {
		return nil, err
	}
	locked, err := h.locker.TryAcquire(sessionPath)
	if err != nil {
		return nil, err
	}
	if !locked {
		ms := newManagedSession(sm.ID(), sessionPath, sm.CWD(), true)
		ms.startReadOnlyTail()
		h.mu.Lock()
		cleanPath := filepath.Clean(sessionPath)
		h.byID[ms.id] = ms
		h.pathToID[cleanPath] = ms.id
		h.idToPath[ms.id] = cleanPath
		h.mu.Unlock()
		return ms, nil
	}

	svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{
		CWD:            sm.CWD(),
		AgentDir:       h.agentDir,
		SessionManager: sm,
	})
	if err != nil {
		h.locker.Release(sessionPath)
		return nil, err
	}
	res, err := coding.CreateAgentSessionFromServices(coding.CreateAgentSessionFromServicesOptions{
		Services:       svcs,
		SessionManager: sm,
	})
	if err != nil {
		h.locker.Release(sessionPath)
		svcs.Close()
		return nil, err
	}
	ms := newManagedSession(res.Session.ID(), sessionPath, res.Session.CWD(), false)
	ms.services = svcs
	ms.sess = res.Session
	_ = res.Session.BindExtensions(ctx, coding.ExtensionBindings{
		UIContext: ms.ui,
		Mode:      extension.ModeRPC,
	})
	ms.startPumps()

	h.mu.Lock()
	cleanPath := filepath.Clean(sessionPath)
	h.byID[ms.id] = ms
	h.pathToID[cleanPath] = ms.id
	h.idToPath[ms.id] = cleanPath
	h.mu.Unlock()
	return ms, nil
}

// Takeover upgrades a read-only session to writable once the external CLI lock is released.
func (h *SessionHub) Takeover(ctx context.Context, id string) (*managedSession, error) {
	h.mu.Lock()
	old, ok := h.byID[id]
	if !ok {
		h.mu.Unlock()
		return nil, errors.New("session not open")
	}
	if !old.readOnly {
		h.mu.Unlock()
		return old, nil
	}
	path := old.path
	delete(h.byID, id)
	delete(h.pathToID, filepath.Clean(path))
	h.mu.Unlock()

	old.close(h.locker)
	return h.Open(ctx, path)
}

// Get returns an open session by ID.
func (h *SessionHub) Get(id string) (*managedSession, bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	ms, ok := h.byID[id]
	return ms, ok
}

// Close shuts down every open session and releases all locks.
func (h *SessionHub) Close() {
	h.mu.Lock()
	all := make([]*managedSession, 0, len(h.byID))
	for _, ms := range h.byID {
		all = append(all, ms)
	}
	h.byID = make(map[string]*managedSession)
	h.pathToID = make(map[string]string)
	h.idToPath = make(map[string]string)
	h.listCached = nil
	h.listValid = false
	h.mu.Unlock()
	for _, ms := range all {
		ms.close(h.locker)
	}
}

// HTTP handlers wired into Server.

func (s *Server) handleSessionsList(w http.ResponseWriter, r *http.Request) {
	cwd := r.URL.Query().Get("cwd")
	list, err := s.hub.List(cwd)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sessions": list})
}

func (s *Server) handleSessionsCreate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		CWD        string `json:"cwd"`
		ResumePath string `json:"resumePath"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	var (
		ms  *managedSession
		err error
	)
	if req.ResumePath != "" {
		ms, err = s.hub.Open(r.Context(), req.ResumePath)
	} else {
		ms, err = s.hub.Create(r.Context(), req.CWD)
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, ms.detailPayload())
}

func (s *Server) handleSessionGet(w http.ResponseWriter, r *http.Request) {
	ms, err := s.hub.Open(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, ms.detailPayload())
}

func (s *Server) handleSessionTakeover(w http.ResponseWriter, r *http.Request) {
	ms, err := s.hub.Takeover(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, ms.detailPayload())
}

func (s *Server) requireWritableSession(w http.ResponseWriter, r *http.Request) (*managedSession, bool) {
	ms, err := s.hub.Open(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return nil, false
	}
	if ms.readOnly || ms.sess == nil {
		writeError(w, http.StatusLocked, "session is currently active in upi CLI (read-only)")
		return nil, false
	}
	return ms, true
}

func (s *Server) handleSessionPrompt(w http.ResponseWriter, r *http.Request) {
	ms, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	var req struct {
		Prompt string `json:"prompt"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Prompt == "" {
		writeError(w, http.StatusBadRequest, "prompt is required")
		return
	}
	go func() {
		if _, err := ms.sess.Send(context.Background(), req.Prompt); err != nil {
			ms.broadcast("prompt_error", map[string]string{"error": err.Error()})
		}
	}()
	writeJSON(w, http.StatusAccepted, map[string]any{"accepted": true})
}

func (s *Server) handleSessionSteer(w http.ResponseWriter, r *http.Request) {
	ms, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	var req struct {
		Text string `json:"text"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Text == "" {
		writeError(w, http.StatusBadRequest, "text is required")
		return
	}
	ms.sess.QueueSteer(req.Text, nil)
	writeJSON(w, http.StatusOK, map[string]any{"queued": "steer"})
}

func (s *Server) handleSessionFollowUp(w http.ResponseWriter, r *http.Request) {
	ms, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	var req struct {
		Text string `json:"text"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Text == "" {
		writeError(w, http.StatusBadRequest, "text is required")
		return
	}
	ms.sess.QueueFollowUp(req.Text, nil)
	writeJSON(w, http.StatusOK, map[string]any{"queued": "followUp"})
}

func (s *Server) handleSessionAbort(w http.ResponseWriter, r *http.Request) {
	ms, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	ms.sess.RequestAbort()
	writeJSON(w, http.StatusOK, map[string]any{"aborted": true})
}

func (s *Server) handleSessionCompact(w http.ResponseWriter, r *http.Request) {
	ms, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	var req struct {
		Instructions string `json:"instructions"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	res, err := ms.sess.Compact(r.Context(), req.Instructions)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleSessionModel(w http.ResponseWriter, r *http.Request) {
	ms, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	var req struct {
		Provider string `json:"provider"`
		ModelID  string `json:"modelId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	model := ms.sess.ModelRegistry().Find(req.Provider, req.ModelID)
	if model == nil {
		writeError(w, http.StatusNotFound, "model not found")
		return
	}
	if err := ms.sess.SetModel(model); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"provider": model.ProviderID(), "id": model.ID, "name": model.DisplayName})
}

func (s *Server) handleSessionThinking(w http.ResponseWriter, r *http.Request) {
	ms, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	var req struct {
		Level string `json:"level"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	if err := ms.sess.SetThinkingLevel(ai.ModelThinkingLevel(req.Level)); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"level": ms.sess.ThinkingLevel()})
}

func (s *Server) handleSessionRename(w http.ResponseWriter, r *http.Request) {
	ms, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	var req struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	if err := ms.sess.SetSessionName(req.Name); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"name": ms.sess.SessionName()})
}

func (s *Server) handleSessionJobs(w http.ResponseWriter, r *http.Request) {
	ms, err := s.hub.Open(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	var jobs []coding.JobSnapshot
	var checksEnabled, checksBusy bool
	if ms.sess != nil {
		jobs = ms.sess.JobsSnapshot()
		checksEnabled = ms.sess.ChecksEnabled()
		checksBusy = ms.sess.ChecksBusy()
	}
	if jobs == nil {
		jobs = []coding.JobSnapshot{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"jobs":          jobs,
		"checksEnabled": checksEnabled,
		"checksBusy":    checksBusy,
	})
}

func (s *Server) handleSessionJobKill(w http.ResponseWriter, r *http.Request) {
	ms, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	killed := ms.sess.KillJob(r.PathValue("jobId"))
	writeJSON(w, http.StatusOK, map[string]any{"killed": killed})
}

func (s *Server) handleSessionWS(w http.ResponseWriter, r *http.Request) {
	ms, err := s.hub.Open(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer func() { _ = conn.Close() }()

	sub := ms.addSubscriber()
	defer ms.removeSubscriber(sub)

	// Send initial snapshot immediately upon subscribe unless caller already fetched REST detail.
	if r.URL.Query().Get("snapshot") != "0" {
		if err := conn.WriteJSON(wsEnvelope{Type: "snapshot", Payload: ms.detailPayload()}); err != nil {
			return
		}
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		for raw := range sub.ch {
			if err := conn.WriteMessage(websocket.TextMessage, raw); err != nil {
				return
			}
		}
	}()

	for {
		_, payload, err := conn.ReadMessage()
		if err != nil {
			break
		}
		var msg struct {
			Type    string          `json:"type"`
			Payload json.RawMessage `json:"payload"`
		}
		if json.Unmarshal(payload, &msg) != nil {
			continue
		}
		switch msg.Type {
		case "ui_response":
			var resp UIResponse
			if json.Unmarshal(msg.Payload, &resp) == nil && resp.ID != "" {
				ms.ui.Resolve(resp)
			}
		case "editor_text_sync":
			var draft struct {
				Text string `json:"text"`
			}
			if json.Unmarshal(msg.Payload, &draft) == nil {
				ms.ui.SyncEditorText(draft.Text)
			}
		}
	}
	ms.removeSubscriber(sub)
	<-done
}
