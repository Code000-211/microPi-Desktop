package daemon

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/MichaelKinsy/PiG/agent"
	"github.com/MichaelKinsy/PiG/ai"
	"github.com/MichaelKinsy/PiG/coding"
	"github.com/MichaelKinsy/PiG/coding/extension"
	"github.com/MichaelKinsy/PiG/coding/micropiext"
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
	Pinned       bool      `json:"pinned,omitempty"`
	Archived     bool      `json:"archived,omitempty"`
}

// wsEnvelope is the JSON wire shape emitted on WS /ws/sessions/:id.
type wsEnvelope struct {
	Type    string `json:"type"`
	Payload any    `json:"payload,omitempty"`
}

type wsSubscriber struct {
	ch chan []byte
}

// managedSession owns either a live writable coding.Session (hydrated asynchronously
// after an instant JSONL preview) or a read-only JSONL viewer when the upi CLI holds
// the advisory lock on the session file.
type managedSession struct {
	id        string
	path      string
	cwd       string
	readOnly  bool
	createdAt time.Time

	ui *WebUIContext

	mu            sync.Mutex
	services      *coding.AgentSessionServices
	sess          *coding.Session
	running       bool
	subscribers   map[*wsSubscriber]struct{}
	unsubAgent    func()
	unsubJobs     func()
	unsubWorkflow func()
	stopWatch     context.CancelFunc
	closed        bool

	previewName     string
	previewMessages []agent.AgentMessage
	previewThinking string
	previewModel    map[string]any

	hydrateDone   chan struct{}
	hydrateCancel context.CancelFunc
	hydrateErr    error
}

func newManagedSession(id, path, cwd string, readOnly bool) *managedSession {
	ms := &managedSession{
		id:          id,
		path:        path,
		cwd:         cwd,
		readOnly:    readOnly,
		createdAt:   time.Now().UTC(),
		subscribers: make(map[*wsSubscriber]struct{}),
		hydrateDone: make(chan struct{}),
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

func (m *managedSession) startPumps(sess *coding.Session) {
	if sess == nil {
		return
	}
	unsubAgent := sess.Subscribe(func(ev agent.AgentEvent) {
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
	unsubJobs := sess.SubscribeJobs(func(eventType string, job coding.JobSnapshot) {
		m.broadcast("job_event", map[string]any{"event": eventType, "job": job})
	})
	unsubWorkflow := sess.SubscribeWorkflow(func(wf coding.WorkflowSnapshot) {
		m.broadcast("workflow_event", wf)
	})
	m.mu.Lock()
	m.unsubAgent = unsubAgent
	m.unsubJobs = unsubJobs
	m.unsubWorkflow = unsubWorkflow
	m.mu.Unlock()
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
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		cancel()
		_ = watcher.Close()
		return
	}
	m.stopWatch = cancel
	m.mu.Unlock()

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

func (m *managedSession) liveSession() *coding.Session {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.sess
}

func (m *managedSession) waitHydrated(ctx context.Context) (*coding.Session, error) {
	if m.readOnly {
		return nil, nil
	}
	select {
	case <-m.hydrateDone:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.hydrateErr != nil {
		return nil, m.hydrateErr
	}
	return m.sess, nil
}

func (m *managedSession) metaPayload(sess *coding.Session) map[string]any {
	out := map[string]any{
		"id":                      m.id,
		"name":                    sess.SessionName(),
		"hydrating":               false,
		"stats":                   sess.GetSessionStats(),
		"contextUsage":            sess.ContextUsage(),
		"thinkingLevel":           sess.ThinkingLevel(),
		"availableThinkingLevels": sess.AvailableThinkingLevels(),
		"jobs":                    sess.JobsSnapshot(),
		"workflow":                sess.WorkflowSnapshot(),
		"checksEnabled":           sess.ChecksEnabled(),
		"checksBusy":              sess.ChecksBusy(),
	}
	if model := sess.Model(); model != nil && model.ID != "" && !(model.ID == "unknown" && model.ProviderID() == "unknown") {
		name := model.DisplayName
		if name == "" {
			name = model.ID
		}
		out["model"] = map[string]any{
			"provider": model.ProviderID(),
			"id":       model.ID,
			"name":     name,
		}
	}
	return out
}

func (m *managedSession) hydrate(ctx context.Context, agentDir string, sm *coding.SessionManager) {
	defer close(m.hydrateDone)

	svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{
		CWD:                   sm.CWD(),
		AgentDir:              agentDir,
		SessionManager:        sm,
		ResourceLoaderOptions: micropiext.DesktopResourceLoaderOptions(sm.CWD(), agentDir),
	})
	if err != nil {
		m.mu.Lock()
		m.hydrateErr = err
		m.mu.Unlock()
		return
	}
	res, err := coding.CreateAgentSessionFromServices(coding.CreateAgentSessionFromServicesOptions{
		Services:       svcs,
		SessionManager: sm,
	})
	if err != nil {
		svcs.Close()
		m.mu.Lock()
		m.hydrateErr = err
		m.mu.Unlock()
		return
	}
	_ = res.Session.BindExtensions(ctx, coding.ExtensionBindings{
		UIContext: m.ui,
		Mode:      extension.ModeRPC,
	})

	m.mu.Lock()
	if m.closed || ctx.Err() != nil {
		m.mu.Unlock()
		_ = res.Session.Close()
		svcs.Close()
		return
	}
	m.services = svcs
	m.sess = res.Session
	m.mu.Unlock()

	m.startPumps(res.Session)
	m.broadcast("session_meta", m.metaPayload(res.Session))
}

func (m *managedSession) close(locker *SessionLocker) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	hydrateCancel := m.hydrateCancel
	hydrateDone := m.hydrateDone
	m.mu.Unlock()

	if hydrateCancel != nil {
		hydrateCancel()
	}
	if hydrateDone != nil {
		<-hydrateDone
	}

	m.mu.Lock()
	unsubAgent := m.unsubAgent
	unsubJobs := m.unsubJobs
	unsubWorkflow := m.unsubWorkflow
	stopWatch := m.stopWatch
	sess := m.sess
	services := m.services
	m.unsubAgent = nil
	m.unsubJobs = nil
	m.unsubWorkflow = nil
	m.stopWatch = nil
	m.sess = nil
	m.services = nil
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
	if unsubWorkflow != nil {
		unsubWorkflow()
	}
	if m.ui != nil {
		m.ui.CancelAll()
	}
	if sess != nil {
		_ = sess.Close()
	}
	if services != nil {
		services.Close()
	}
	if !m.readOnly && m.path != "" && locker != nil {
		locker.Release(m.path)
	}
}

func (m *managedSession) detailPayload() map[string]any {
	m.mu.Lock()
	running := m.running
	sess := m.sess
	previewName := m.previewName
	previewMessages := m.previewMessages
	previewThinking := m.previewThinking
	previewModel := m.previewModel
	m.mu.Unlock()

	out := map[string]any{
		"id":       m.id,
		"path":     m.path,
		"cwd":      m.cwd,
		"readOnly": m.readOnly,
		"running":  running,
		"ui":       m.ui.Snapshot(),
	}
	if sess != nil {
		out["hydrating"] = false
		out["name"] = sess.SessionName()
		out["messages"] = sess.Messages()
		out["stats"] = sess.GetSessionStats()
		out["contextUsage"] = sess.ContextUsage()
		out["thinkingLevel"] = sess.ThinkingLevel()
		out["availableThinkingLevels"] = sess.AvailableThinkingLevels()
		out["jobs"] = sess.JobsSnapshot()
		out["workflow"] = sess.WorkflowSnapshot()
		out["checksEnabled"] = sess.ChecksEnabled()
		out["checksBusy"] = sess.ChecksBusy()
		if model := sess.Model(); model != nil && model.ID != "" && !(model.ID == "unknown" && model.ProviderID() == "unknown") {
			name := model.DisplayName
			if name == "" {
				name = model.ID
			}
			out["model"] = map[string]any{"provider": model.ProviderID(), "id": model.ID, "name": name}
		}
		return out
	}
	if m.readOnly && m.path != "" {
		out["hydrating"] = false
		if sm, err := coding.LoadSessionFile(m.path); err == nil {
			sctx := sm.BuildSessionContext()
			out["name"] = sm.GetSessionName()
			if sctx.Messages != nil {
				out["messages"] = sctx.Messages
			} else {
				out["messages"] = []agent.AgentMessage{}
			}
			if sctx.ThinkingLevel != "" {
				out["thinkingLevel"] = sctx.ThinkingLevel
			}
			if sctx.Model != nil && (sctx.Model.Provider != "" || sctx.Model.ModelID != "") {
				out["model"] = map[string]any{
					"provider": sctx.Model.Provider,
					"id":       sctx.Model.ModelID,
					"name":     sctx.Model.ModelID,
				}
			}
			return out
		}
	}
	out["hydrating"] = !m.readOnly
	out["name"] = previewName
	if previewMessages != nil {
		out["messages"] = previewMessages
	} else {
		out["messages"] = []agent.AgentMessage{}
	}
	if previewThinking != "" {
		out["thinkingLevel"] = previewThinking
	}
	if previewModel != nil {
		out["model"] = previewModel
	}
	out["jobs"] = []coding.JobSnapshot{}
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
	activeAll := make([]*managedSession, 0, len(h.byID))
	for _, ms := range h.byID {
		activeAll = append(activeAll, ms)
		if ms.path != "" {
			activeByPath[filepath.Clean(ms.path)] = ms
		}
	}
	h.mu.RUnlock()

	out := make([]SessionSummary, 0, len(infos)+len(activeAll))
	seenPath := make(map[string]bool, len(infos))
	seenID := make(map[string]bool, len(infos))
	for _, info := range infos {
		cleanPath := filepath.Clean(info.Path)
		seenPath[cleanPath] = true
		seenID[info.ID] = true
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
			liveSess := ms.sess
			ms.mu.Unlock()
			if liveSess != nil {
				if name := liveSess.SessionName(); name != "" {
					sum.Name = name
				}
			}
		}
		out = append(out, sum)
	}

	cleanFilter := ""
	if cwd != "" {
		cleanFilter = filepath.Clean(cwd)
	}
	for _, ms := range activeAll {
		if seenID[ms.id] || (ms.path != "" && seenPath[filepath.Clean(ms.path)]) {
			continue
		}
		if cleanFilter != "" && filepath.Clean(ms.cwd) != cleanFilter {
			continue
		}
		ms.mu.Lock()
		running := ms.running
		readOnly := ms.readOnly
		liveSess := ms.sess
		previewName := ms.previewName
		previewCount := len(ms.previewMessages)
		createdAt := ms.createdAt
		ms.mu.Unlock()

		sum := SessionSummary{
			ID:           ms.id,
			Path:         ms.path,
			CWD:          ms.cwd,
			Name:         previewName,
			MessageCount: previewCount,
			Created:      createdAt,
			Modified:     createdAt,
			Active:       true,
			Running:      running,
			ReadOnly:     readOnly,
		}
		if liveSess != nil {
			sum.Name = liveSess.SessionName()
			sum.MessageCount = len(liveSess.Messages())
		}
		out = append(out, sum)
	}

	slices.SortStableFunc(out, func(a, b SessionSummary) int {
		return cmp.Compare(b.Modified.UnixMilli(), a.Modified.UnixMilli())
	})
	return out, nil
}

// CreateSessionOptions configures optional initial model and thinking settings for a new session.
type CreateSessionOptions struct {
	Provider      string
	ModelID       string
	ThinkingLevel string
}

// Create starts a brand-new persisted coding.Session in cwd.
func (h *SessionHub) Create(ctx context.Context, cwd string, opts CreateSessionOptions) (*managedSession, error) {
	if cwd == "" {
		return nil, errors.New("cwd is required")
	}
	svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{
		CWD:                   cwd,
		AgentDir:              h.agentDir,
		ResourceLoaderOptions: micropiext.DesktopResourceLoaderOptions(cwd, h.agentDir),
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
	if opts.Provider != "" && opts.ModelID != "" {
		model := res.Session.ModelRegistry().Find(opts.Provider, opts.ModelID)
		if model == nil {
			_ = res.Session.Close()
			if path != "" {
				h.locker.Release(path)
			}
			svcs.Close()
			return nil, fmt.Errorf("model %s/%s not found", opts.Provider, opts.ModelID)
		}
		if err := res.Session.SetModel(model); err != nil {
			_ = res.Session.Close()
			if path != "" {
				h.locker.Release(path)
			}
			svcs.Close()
			return nil, err
		}
	}
	if opts.ThinkingLevel != "" {
		_ = res.Session.SetThinkingLevel(ai.ModelThinkingLevel(opts.ThinkingLevel))
	}
	ms := newManagedSession(res.Session.ID(), path, res.Session.CWD(), false)
	ms.services = svcs
	ms.sess = res.Session
	_ = res.Session.BindExtensions(ctx, coding.ExtensionBindings{
		UIContext: ms.ui,
		Mode:      extension.ModeRPC,
	})
	ms.startPumps(res.Session)
	close(ms.hydrateDone)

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

// Open resumes an existing session JSONL by path or ID. Persisted sessions return an instant
// JSONL preview while AgentSessionServices and extensions hydrate asynchronously in the background.
// When another process (such as upi CLI) holds the advisory flock, the session opens read-only
// with fsnotify live-tailing.
func (h *SessionHub) Open(_ context.Context, pathOrID string) (*managedSession, error) {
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
	sctx := sm.BuildSessionContext()
	previewName := sm.GetSessionName()
	previewMsgs := sctx.Messages
	if previewMsgs == nil {
		previewMsgs = []agent.AgentMessage{}
	}
	var previewModel map[string]any
	if sctx.Model != nil && (sctx.Model.Provider != "" || sctx.Model.ModelID != "") {
		previewModel = map[string]any{
			"provider": sctx.Model.Provider,
			"id":       sctx.Model.ModelID,
			"name":     sctx.Model.ModelID,
		}
	}

	locked, err := h.locker.TryAcquire(sessionPath)
	if err != nil {
		return nil, err
	}
	cleanPath := filepath.Clean(sessionPath)
	if !locked {
		ms := newManagedSession(sm.ID(), sessionPath, sm.CWD(), true)
		ms.previewName = previewName
		ms.previewMessages = previewMsgs
		ms.previewThinking = sctx.ThinkingLevel
		ms.previewModel = previewModel
		close(ms.hydrateDone)

		h.mu.Lock()
		if existing, ok := h.byID[ms.id]; ok {
			h.mu.Unlock()
			return existing, nil
		}
		h.byID[ms.id] = ms
		h.pathToID[cleanPath] = ms.id
		h.idToPath[ms.id] = cleanPath
		h.mu.Unlock()

		ms.startReadOnlyTail()
		return ms, nil
	}

	hydrateCtx, hydrateCancel := context.WithCancel(context.Background())
	ms := newManagedSession(sm.ID(), sessionPath, sm.CWD(), false)
	ms.previewName = previewName
	ms.previewMessages = previewMsgs
	ms.previewThinking = sctx.ThinkingLevel
	ms.previewModel = previewModel
	ms.hydrateCancel = hydrateCancel

	h.mu.Lock()
	if existing, ok := h.byID[ms.id]; ok {
		h.mu.Unlock()
		hydrateCancel()
		close(ms.hydrateDone)
		return existing, nil
	}
	h.byID[ms.id] = ms
	h.pathToID[cleanPath] = ms.id
	h.idToPath[ms.id] = cleanPath
	h.mu.Unlock()

	go ms.hydrate(hydrateCtx, h.agentDir, sm)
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

// RefreshModels reloads models.json in every currently open hydrated session so newly
// added or updated local providers can be selected immediately without reopening chats.
func (h *SessionHub) RefreshModels(ctx context.Context) {
	h.mu.RLock()
	sessions := make([]*coding.Session, 0, len(h.byID))
	for _, ms := range h.byID {
		if sess := ms.liveSession(); sess != nil {
			sessions = append(sessions, sess)
		}
	}
	h.mu.RUnlock()
	for _, sess := range sessions {
		if reg := sess.ModelRegistry(); reg != nil {
			reg.Refresh(ctx, ai.ModelsRefreshOptions{})
		}
	}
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

func (h *SessionHub) invalidateList() {
	h.mu.Lock()
	h.listValid = false
	h.mu.Unlock()
}

// HTTP handlers wired into Server.

func (s *Server) handleSessionsList(w http.ResponseWriter, r *http.Request) {
	cwd := r.URL.Query().Get("cwd")
	list, err := s.hub.List(cwd)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	pinned, archived := s.state.SessionFlags()
	for i := range list {
		list[i].Pinned = pinned[list[i].ID]
		list[i].Archived = archived[list[i].ID]
	}
	writeJSON(w, http.StatusOK, map[string]any{"sessions": list})
}

func (s *Server) handleSessionMetaPatch(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req struct {
		Pinned   *bool `json:"pinned"`
		Archived *bool `json:"archived"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	pinned, archived, err := s.state.UpdateSessionMeta(id, req.Pinned, req.Archived)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"id":       id,
		"pinned":   pinned,
		"archived": archived,
	})
}

func (s *Server) handleSessionsCreate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		CWD           string `json:"cwd"`
		ResumePath    string `json:"resumePath"`
		Provider      string `json:"provider"`
		ModelID       string `json:"modelId"`
		ThinkingLevel string `json:"thinkingLevel"`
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
		ms, err = s.hub.Create(r.Context(), req.CWD, CreateSessionOptions{
			Provider:      strings.TrimSpace(req.Provider),
			ModelID:       strings.TrimSpace(req.ModelID),
			ThinkingLevel: strings.TrimSpace(req.ThinkingLevel),
		})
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

func (s *Server) requireWritableSession(w http.ResponseWriter, r *http.Request) (*managedSession, *coding.Session, bool) {
	ms, err := s.hub.Open(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return nil, nil, false
	}
	if ms.readOnly {
		writeError(w, http.StatusLocked, "session is currently active in upi CLI (read-only)")
		return nil, nil, false
	}
	sess, err := ms.waitHydrated(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return nil, nil, false
	}
	if sess == nil {
		writeError(w, http.StatusLocked, "session is not writable")
		return nil, nil, false
	}
	return ms, sess, true
}

func (s *Server) handleSessionPrompt(w http.ResponseWriter, r *http.Request) {
	ms, sess, ok := s.requireWritableSession(w, r)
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
		if err := sess.Prompt(context.Background(), req.Prompt); err != nil {
			ms.broadcast("prompt_error", map[string]string{"error": err.Error()})
		}
	}()
	writeJSON(w, http.StatusAccepted, map[string]any{"accepted": true})
}

func (s *Server) handleSessionSteer(w http.ResponseWriter, r *http.Request) {
	_, sess, ok := s.requireWritableSession(w, r)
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
	sess.QueueSteer(req.Text, nil)
	writeJSON(w, http.StatusOK, map[string]any{"queued": "steer"})
}

func (s *Server) handleSessionFollowUp(w http.ResponseWriter, r *http.Request) {
	_, sess, ok := s.requireWritableSession(w, r)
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
	sess.QueueFollowUp(req.Text, nil)
	writeJSON(w, http.StatusOK, map[string]any{"queued": "followUp"})
}

func (s *Server) handleSessionAbort(w http.ResponseWriter, r *http.Request) {
	_, sess, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	sess.RequestAbort()
	writeJSON(w, http.StatusOK, map[string]any{"aborted": true})
}

func (s *Server) handleSessionCompact(w http.ResponseWriter, r *http.Request) {
	_, sess, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	var req struct {
		Instructions string `json:"instructions"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	res, err := sess.Compact(r.Context(), req.Instructions)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleSessionModel(w http.ResponseWriter, r *http.Request) {
	_, sess, ok := s.requireWritableSession(w, r)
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
	model := sess.ModelRegistry().Find(req.Provider, req.ModelID)
	if model == nil {
		writeError(w, http.StatusNotFound, "model not found")
		return
	}
	if err := sess.SetModel(model); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"provider": model.ProviderID(), "id": model.ID, "name": model.DisplayName})
}

func (s *Server) handleSessionThinking(w http.ResponseWriter, r *http.Request) {
	_, sess, ok := s.requireWritableSession(w, r)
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
	if err := sess.SetThinkingLevel(ai.ModelThinkingLevel(req.Level)); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"level": sess.ThinkingLevel()})
}

func (s *Server) handleSessionRename(w http.ResponseWriter, r *http.Request) {
	_, sess, ok := s.requireWritableSession(w, r)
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
	if err := sess.SetSessionName(req.Name); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.hub.invalidateList()
	writeJSON(w, http.StatusOK, map[string]any{"name": sess.SessionName()})
}

func (s *Server) handleSessionJobs(w http.ResponseWriter, r *http.Request) {
	ms, err := s.hub.Open(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	var jobs []coding.JobSnapshot
	var checksEnabled, checksBusy bool
	if sess := ms.liveSession(); sess != nil {
		jobs = sess.JobsSnapshot()
		checksEnabled = sess.ChecksEnabled()
		checksBusy = sess.ChecksBusy()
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
	_, sess, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	killed := sess.KillJob(r.PathValue("jobId"))
	writeJSON(w, http.StatusOK, map[string]any{"killed": killed})
}

func (s *Server) handleSessionJobMessage(w http.ResponseWriter, r *http.Request) {
	_, sess, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	var req struct {
		Message string `json:"message"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Message) == "" {
		writeError(w, http.StatusBadRequest, "message is required")
		return
	}
	msg, err := sess.MessageJob(r.PathValue("jobId"), strings.TrimSpace(req.Message))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"message": msg})
}

func (s *Server) handleSessionJobTranscript(w http.ResponseWriter, r *http.Request) {
	ms, err := s.hub.Open(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	jobID := r.PathValue("jobId")
	var entries []coding.TranscriptEntry
	var messages []coding.HubMessage
	if sess := ms.liveSession(); sess != nil {
		entries = sess.JobTranscript(jobID)
		messages = sess.JobMessages(jobID)
	}
	if entries == nil {
		entries = []coding.TranscriptEntry{}
	}
	if messages == nil {
		messages = []coding.HubMessage{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"entries":  entries,
		"messages": messages,
	})
}

func (s *Server) handleSessionCommands(w http.ResponseWriter, r *http.Request) {
	ms, err := s.hub.Open(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	var cmds []extension.SlashCommandInfo
	if sess := ms.liveSession(); sess != nil {
		cmds = sess.SlashCommands()
	}
	if cmds == nil {
		cmds = []extension.SlashCommandInfo{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"commands": cmds})
}

func (s *Server) handleSessionWorkflowGet(w http.ResponseWriter, r *http.Request) {
	ms, err := s.hub.Open(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	var wf coding.WorkflowSnapshot
	if sess := ms.liveSession(); sess != nil {
		wf = sess.WorkflowSnapshot()
	}
	writeJSON(w, http.StatusOK, wf)
}

func (s *Server) handleSessionWorkflowAction(w http.ResponseWriter, r *http.Request) {
	_, sess, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	var req struct {
		Action  string         `json:"action"`
		Payload map[string]any `json:"payload"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Action) == "" {
		writeError(w, http.StatusBadRequest, "action is required")
		return
	}
	wf, err := sess.ExecuteWorkflowAction(r.Context(), req.Action, req.Payload)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, wf)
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
	} else if r.URL.Query().Get("meta") == "1" {
		if sess := ms.liveSession(); sess != nil {
			if err := conn.WriteJSON(wsEnvelope{Type: "session_meta", Payload: ms.metaPayload(sess)}); err != nil {
				return
			}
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
