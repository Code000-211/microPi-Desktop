package daemon

import (
	"cmp"
	"context"
	"encoding/base64"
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
	"sync/atomic"
	"time"

	"github.com/MichaelKinsy/PiG/agent"
	"github.com/MichaelKinsy/PiG/ai"
	"github.com/MichaelKinsy/PiG/coding"
	"github.com/MichaelKinsy/PiG/coding/extension"
	"github.com/MichaelKinsy/PiG/coding/micropiext"
	"github.com/fsnotify/fsnotify"
	"github.com/gorilla/websocket"
)

const maxChatInputBodyBytes = 20 << 20 // 20 MiB

var (
	wsPingInterval = 25 * time.Second
	wsPongWait     = 60 * time.Second
	wsWriteWait    = 10 * time.Second

	allowedImageMIMEs = map[string]bool{
		"image/png":  true,
		"image/jpeg": true,
		"image/webp": true,
		"image/gif":  true,
	}

	errSessionNotFound = errors.New("session not found")
	errSessionLocked   = errors.New("session is currently active in upi CLI (read-only)")
)

func normalizeChecksSnapshot(snap coding.ChecksSnapshot) coding.ChecksSnapshot {
	if snap.Diagnostics == nil {
		snap.Diagnostics = []coding.CheckDiagnostic{}
	}
	return snap
}

// SessionSummary describes a persisted or active session returned by GET /api/sessions.
type SessionSummary struct {
	ID             string    `json:"id"`
	Path           string    `json:"path"`
	CWD            string    `json:"cwd"`
	Name           string    `json:"name,omitempty"`
	FirstMessage   string    `json:"firstMessage,omitempty"`
	MessageCount   int       `json:"messageCount"`
	Created        time.Time `json:"created"`
	Modified       time.Time `json:"modified"`
	Active         bool      `json:"active"`
	Running        bool      `json:"running"`
	ReadOnly       bool      `json:"readOnly"`
	ReadOnlyReason string    `json:"readOnlyReason,omitempty"` // "cli_locked" | "cwd_missing"
	CWDMissing     bool      `json:"cwdMissing,omitempty"`
	Pinned         bool      `json:"pinned,omitempty"`
	Archived       bool      `json:"archived,omitempty"`
}

// wsEnvelope is the JSON wire shape emitted on WS /ws/sessions/:id.
type wsEnvelope struct {
	Type    string `json:"type"`
	Payload any    `json:"payload,omitempty"`
}

type wsSubscriber struct {
	priority chan []byte
	ch       chan []byte
	closed   chan struct{}
}

// isPriorityWSEvent reports whether msgType carries critical UI/control state that must
// never be dropped due to high-frequency streaming delta backpressure.
func isPriorityWSEvent(msgType string) bool {
	switch msgType {
	case "ui_request", "ui_resolved", "ui_auto_approve", "ui_notify",
		"ui_widget", "ui_status", "ui_working", "ui_title",
		"session_meta", "session_reloaded", "workflow_event",
		"check_report", "prompt_error", "readonly_updated":
		return true
	default:
		return false
	}
}

// managedSession owns either a live writable coding.Session (hydrated asynchronously
// after an instant JSONL preview) or a read-only JSONL viewer when the upi CLI holds
// the advisory lock on the session file.
type managedSession struct {
	id             string
	path           string
	cwd            string
	readOnly       bool
	cwdMissing     bool
	readOnlyReason string
	createdAt      time.Time

	ui *WebUIContext

	mu            sync.Mutex
	services      *coding.AgentSessionServices
	sess          *coding.Session
	running       bool
	subscribers   map[*wsSubscriber]struct{}
	unsubAgent    func()
	unsubJobs     func()
	unsubWorkflow func()
	unsubChecks   func()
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
	ms.ui = NewWebUIContext(ms.broadcast, WithHasSubscribers(ms.hasSubscribers))
	return ms
}

func (m *managedSession) hasSubscribers() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.subscribers) > 0
}

func (m *managedSession) broadcast(msgType string, payload any) {
	raw, err := json.Marshal(wsEnvelope{Type: msgType, Payload: payload})
	if err != nil {
		return
	}
	prio := isPriorityWSEvent(msgType)
	m.mu.Lock()
	for sub := range m.subscribers {
		if prio {
			select {
			case sub.priority <- raw:
			default:
				// Priority buffer is isolated from streaming deltas and holds 256 messages;
				// evict the oldest queued delta if ever full so critical UI events still win.
				select {
				case <-sub.priority:
				default:
				}
				select {
				case sub.priority <- raw:
				default:
				}
			}
			continue
		}
		select {
		case sub.ch <- raw:
		default:
			// Slow subscriber drops streaming delta; critical UI/control events use sub.priority.
		}
	}
	m.mu.Unlock()
}

func (m *managedSession) addSubscriber() *wsSubscriber {
	sub := &wsSubscriber{
		priority: make(chan []byte, 256),
		ch:       make(chan []byte, 256),
		closed:   make(chan struct{}),
	}
	m.mu.Lock()
	m.subscribers[sub] = struct{}{}
	m.mu.Unlock()
	return sub
}

func (m *managedSession) removeSubscriber(sub *wsSubscriber) {
	m.mu.Lock()
	if _, ok := m.subscribers[sub]; ok {
		delete(m.subscribers, sub)
		close(sub.closed)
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
		case agent.AgentSettledEvent:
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
	unsubChecks := sess.SubscribeChecks(func(snap coding.ChecksSnapshot) {
		m.broadcast("check_report", map[string]any{"checks": normalizeChecksSnapshot(snap)})
	})
	m.mu.Lock()
	m.unsubAgent = unsubAgent
	m.unsubJobs = unsubJobs
	m.unsubWorkflow = unsubWorkflow
	m.unsubChecks = unsubChecks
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
		"compactionThreshold":     sess.CompactionThreshold(),
		"thinkingLevel":           sess.ThinkingLevel(),
		"availableThinkingLevels": sess.AvailableThinkingLevels(),
		"jobs":                    sess.JobsSnapshot(),
		"workflow":                sess.WorkflowSnapshot(),
		"checksEnabled":           sess.ChecksEnabled(),
		"checksBusy":              sess.ChecksBusy(),
		"checks":                  normalizeChecksSnapshot(sess.ChecksSnapshot()),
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

	if !checksDefaultEnabled(agentDir, sm.CWD()) {
		res.Session.SetChecksEnabled(false)
	}

	m.mu.Lock()
	if m.closed || ctx.Err() != nil {
		m.mu.Unlock()
		res.Session.EmitSessionShutdown("quit")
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
	unsubChecks := m.unsubChecks
	stopWatch := m.stopWatch
	sess := m.sess
	services := m.services
	m.unsubAgent = nil
	m.unsubJobs = nil
	m.unsubWorkflow = nil
	m.unsubChecks = nil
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
	if unsubChecks != nil {
		unsubChecks()
	}
	if m.ui != nil {
		m.ui.CancelAll()
	}
	if sess != nil {
		sess.EmitSessionShutdown("quit")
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
		"id":         m.id,
		"path":       m.path,
		"cwd":        m.cwd,
		"readOnly":   m.readOnly,
		"cwdMissing": m.cwdMissing,
		"running":    running,
		"ui":         m.ui.Snapshot(),
	}
	if m.readOnlyReason != "" {
		out["readOnlyReason"] = m.readOnlyReason
	}
	if sess != nil {
		out["hydrating"] = false
		out["name"] = sess.SessionName()
		out["messages"] = sess.Messages()
		out["stats"] = sess.GetSessionStats()
		out["contextUsage"] = sess.ContextUsage()
		out["compactionThreshold"] = sess.CompactionThreshold()
		out["thinkingLevel"] = sess.ThinkingLevel()
		out["availableThinkingLevels"] = sess.AvailableThinkingLevels()
		out["jobs"] = sess.JobsSnapshot()
		out["workflow"] = sess.WorkflowSnapshot()
		out["checksEnabled"] = sess.ChecksEnabled()
		out["checksBusy"] = sess.ChecksBusy()
		out["checks"] = normalizeChecksSnapshot(sess.ChecksSnapshot())
		if model := sess.Model(); model != nil && model.ID != "" && !(model.ID == "unknown" && model.ProviderID() == "unknown") {
			name := model.DisplayName
			if name == "" {
				name = model.ID
			}
			out["model"] = map[string]any{"provider": model.ProviderID(), "id": model.ID, "name": name}
		}
		return out
	}
	out["checks"] = coding.ChecksSnapshot{Diagnostics: []coding.CheckDiagnostic{}}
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

const maxSessionListInspectWorkers = 10

type sessionsDirFingerprint struct {
	files    int
	totalSz  int64
	maxMtime int64
	hash     uint64
}

type sessionFileCacheKey struct {
	mtimeUnixNano int64
	size          int64
}

type sessionFileStat struct {
	path      string
	cleanPath string
	key       sessionFileCacheKey
}

type sessionFileCacheEntry struct {
	key   sessionFileCacheKey
	info  coding.SessionInfo
	valid bool // false for corrupt/headerless/dropped files so unchanged bad files are not re-parsed
}

type listFlight struct {
	done  chan struct{}
	gen   uint64
	infos []coding.SessionInfo
	err   error
}

// scanSessionFiles walks <agentDir>/sessions/*/*.jsonl once and returns both
// per-file stat metadata (for incremental parsing) and the directory fingerprint.
// A missing sessions directory returns an empty slice and nil error, matching coding.ListAllSessions.
func scanSessionFiles(agentDir string) ([]sessionFileStat, sessionsDirFingerprint, error) {
	root := filepath.Join(agentDir, "sessions")
	dirs, err := os.ReadDir(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, sessionsDirFingerprint{}, nil
		}
		return nil, sessionsDirFingerprint{}, err
	}
	h := fnv.New64a()
	var fp sessionsDirFingerprint
	var files []sessionFileStat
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
			path := filepath.Join(subDir, name)
			files = append(files, sessionFileStat{
				path:      path,
				cleanPath: filepath.Clean(path),
				key: sessionFileCacheKey{
					mtimeUnixNano: mt,
					size:          sz,
				},
			})
		}
	}
	fp.hash = h.Sum64()
	return files, fp, nil
}

// SessionHub coordinates all open coding.Session instances inside upi-daemon.
type SessionHub struct {
	agentDir string
	locker   *SessionLocker

	// inspectSessionFile overrides coding.InspectSessionFileLite in tests.
	inspectSessionFile func(path string) (coding.SessionInfo, error)

	mu         sync.RWMutex
	byID       map[string]*managedSession
	pathToID   map[string]string
	idToPath   map[string]string
	deleting   map[string]bool
	listFP     sessionsDirFingerprint
	listCached []coding.SessionInfo
	listByPath map[string]sessionFileCacheEntry
	listValid  bool
	listGen    uint64
	listFlight *listFlight
}

// NewSessionHub creates an empty SessionHub sharing agentDir and locker.
func NewSessionHub(agentDir string, locker *SessionLocker) *SessionHub {
	return &SessionHub{
		agentDir: agentDir,
		locker:   locker,
		byID:     make(map[string]*managedSession),
		pathToID: make(map[string]string),
		idToPath: make(map[string]string),
		deleting: make(map[string]bool),
	}
}

func (h *SessionHub) listAllCached() ([]coding.SessionInfo, error) {
	for attempt := 0; attempt < 2; attempt++ {
		// Join an already-running scan before even walking the filesystem so concurrent
		// /api/sessions polls share one in-flight scan instead of stampeding.
		h.mu.RLock()
		existing := h.listFlight
		h.mu.RUnlock()
		if existing != nil {
			<-existing.done
			h.mu.RLock()
			stale := h.listGen != existing.gen
			h.mu.RUnlock()
			if stale && attempt == 0 {
				continue
			}
			return existing.infos, existing.err
		}

		agentDir := h.agentDir
		if agentDir == "" {
			agentDir = coding.DefaultAgentDir()
		}

		files, fp, err := scanSessionFiles(agentDir)
		if err != nil {
			return nil, err
		}

		h.mu.Lock()
		if h.listValid && h.listFP == fp {
			cached := h.listCached
			h.mu.Unlock()
			return cached, nil
		}
		if h.listFlight != nil {
			existing = h.listFlight
			h.mu.Unlock()
			<-existing.done
			h.mu.RLock()
			stale := h.listGen != existing.gen
			h.mu.RUnlock()
			if stale && attempt == 0 {
				continue
			}
			return existing.infos, existing.err
		}
		gen := h.listGen
		flight := &listFlight{done: make(chan struct{}), gen: gen}
		h.listFlight = flight
		// listByPath is replaced wholesale on commit (never mutated in place), so reading prev unlocked is race-free.
		prev := h.listByPath
		inspect := h.inspectSessionFile
		if inspect == nil {
			inspect = coding.InspectSessionFileLite
		}
		h.mu.Unlock()

		finished := false
		defer func() {
			if !finished {
				h.mu.Lock()
				if h.listFlight == flight {
					h.listFlight = nil
				}
				close(flight.done)
				h.mu.Unlock()
			}
		}()

		nextByPath := make(map[string]sessionFileCacheEntry, len(files))
		var toParse []int
		for i, f := range files {
			if cached, ok := prev[f.cleanPath]; ok && cached.key == f.key {
				nextByPath[f.cleanPath] = cached
				continue
			}
			toParse = append(toParse, i)
		}

		if len(toParse) > 0 {
			type parseResult struct {
				entry     sessionFileCacheEntry
				cacheable bool
			}
			results := make([]parseResult, len(toParse))
			runOne := func(idx int) {
				f := files[toParse[idx]]
				info, parseErr := inspect(f.path)
				if parseErr != nil {
					// Do not permanently negative-cache transient OS/I/O errors (e.g. ENOENT, EACCES, EMFILE).
					var pathErr *os.PathError
					if errors.Is(parseErr, os.ErrNotExist) || errors.Is(parseErr, os.ErrPermission) || errors.As(parseErr, &pathErr) {
						return
					}
					results[idx] = parseResult{
						entry:     sessionFileCacheEntry{key: f.key, valid: false},
						cacheable: true,
					}
					return
				}
				results[idx] = parseResult{
					entry:     sessionFileCacheEntry{key: f.key, info: info, valid: true},
					cacheable: true,
				}
			}

			if len(toParse) == 1 {
				runOne(0)
			} else {
				workers := min(maxSessionListInspectWorkers, len(toParse))
				var next atomic.Int64
				var wg sync.WaitGroup
				wg.Add(workers)
				for range workers {
					go func() {
						defer wg.Done()
						for {
							idx := int(next.Add(1)) - 1
							if idx >= len(toParse) {
								return
							}
							runOne(idx)
						}
					}()
				}
				wg.Wait()
			}

			for idx, res := range results {
				if res.cacheable {
					nextByPath[files[toParse[idx]].cleanPath] = res.entry
				}
			}
		}

		infos := make([]coding.SessionInfo, 0, len(files))
		for _, f := range files {
			if entry, ok := nextByPath[f.cleanPath]; ok && entry.valid {
				infos = append(infos, entry.info)
			}
		}
		slices.SortStableFunc(infos, func(a, b coding.SessionInfo) int {
			if c := cmp.Compare(b.Modified.UnixMilli(), a.Modified.UnixMilli()); c != 0 {
				return c
			}
			return strings.Compare(filepath.Base(b.Path), filepath.Base(a.Path))
		})

		h.mu.Lock()
		if h.listGen == gen {
			h.listFP = fp
			h.listCached = infos
			h.listByPath = nextByPath
			h.listValid = true
			for _, info := range infos {
				if info.ID != "" && info.Path != "" {
					h.idToPath[info.ID] = filepath.Clean(info.Path)
				}
			}
		}
		flight.infos = infos
		flight.err = nil
		if h.listFlight == flight {
			h.listFlight = nil
		}
		close(flight.done)
		finished = true
		h.mu.Unlock()
		return infos, nil
	}
	return nil, nil
}

// List returns persisted sessions across agentDir (or filtered to cwd) merged with live status.
func (h *SessionHub) List(cwd string) ([]SessionSummary, error) {
	var (
		infos []coding.SessionInfo
		err   error
	)
	infos, err = h.listAllCached()
	if err != nil {
		return nil, err
	}
	if cwd != "" {
		filtered := make([]coding.SessionInfo, 0, len(infos))
		for _, info := range infos {
			if pathsEqual(info.CWD, cwd) {
				filtered = append(filtered, info)
			}
		}
		infos = filtered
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

	cwdExistsCache := make(map[string]bool)
	checkCWDExists := func(dir string) bool {
		key := canonicalPath(dir)
		if key == "" {
			return false
		}
		if exists, ok := cwdExistsCache[key]; ok {
			return exists
		}
		st, statErr := os.Stat(dir)
		exists := statErr == nil && st.IsDir()
		cwdExistsCache[key] = exists
		return exists
	}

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
		cwdExists := checkCWDExists(info.CWD)
		var msCWDMissing bool
		var msReadOnlyReason string
		if ms, ok := activeByPath[cleanPath]; ok {
			ms.mu.Lock()
			sum.Active = true
			sum.Running = ms.running
			sum.ReadOnly = ms.readOnly
			msCWDMissing = ms.cwdMissing
			msReadOnlyReason = ms.readOnlyReason
			liveSess := ms.sess
			ms.mu.Unlock()
			if liveSess != nil {
				if name := liveSess.SessionName(); name != "" {
					sum.Name = name
				}
			}
		}
		if !cwdExists || msCWDMissing {
			sum.CWDMissing = true
			sum.ReadOnly = true
			sum.ReadOnlyReason = "cwd_missing"
		} else if sum.ReadOnly {
			if msReadOnlyReason != "" {
				sum.ReadOnlyReason = msReadOnlyReason
			} else {
				sum.ReadOnlyReason = "cli_locked"
			}
		}
		out = append(out, sum)
	}

	for _, ms := range activeAll {
		if seenID[ms.id] || (ms.path != "" && seenPath[filepath.Clean(ms.path)]) {
			continue
		}
		if cwd != "" && !pathsEqual(ms.cwd, cwd) {
			continue
		}
		ms.mu.Lock()
		running := ms.running
		readOnly := ms.readOnly
		cwdMissing := ms.cwdMissing
		readOnlyReason := ms.readOnlyReason
		liveSess := ms.sess
		previewName := ms.previewName
		previewCount := len(ms.previewMessages)
		createdAt := ms.createdAt
		ms.mu.Unlock()

		cwdExists := checkCWDExists(ms.cwd)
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
		if !cwdExists || cwdMissing {
			sum.CWDMissing = true
			sum.ReadOnly = true
			sum.ReadOnlyReason = "cwd_missing"
		} else if sum.ReadOnly {
			if readOnlyReason != "" {
				sum.ReadOnlyReason = readOnlyReason
			} else {
				sum.ReadOnlyReason = "cli_locked"
			}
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
	if !checksDefaultEnabled(h.agentDir, res.Session.CWD()) {
		res.Session.SetChecksEnabled(false)
	}
	ms := newManagedSession(res.Session.ID(), path, res.Session.CWD(), false)
	ms.services = svcs
	ms.sess = res.Session
	_ = res.Session.BindExtensions(context.Background(), coding.ExtensionBindings{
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
	h.listGen++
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

	cleanPath := filepath.Clean(sessionPath)
	if st, statErr := os.Stat(sm.CWD()); statErr != nil || !st.IsDir() {
		ms := newManagedSession(sm.ID(), sessionPath, sm.CWD(), true)
		ms.cwdMissing = true
		ms.readOnlyReason = "cwd_missing"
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
		return ms, nil
	}

	locked, err := h.locker.TryAcquire(sessionPath)
	if err != nil {
		return nil, err
	}
	if !locked {
		ms := newManagedSession(sm.ID(), sessionPath, sm.CWD(), true)
		ms.cwdMissing = false
		ms.readOnlyReason = "cli_locked"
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
		h.locker.Release(sessionPath)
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
	if old.cwdMissing {
		h.mu.Unlock()
		return nil, errors.New("cannot take over session: working directory no longer exists")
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

// Delete closes and deletes a session JSONL and its sidecar lockfile, rejecting sessions
// that are currently locked by an active CLI process.
func (h *SessionHub) Delete(id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return errSessionNotFound
	}

	h.mu.Lock()
	if h.deleting[id] {
		h.mu.Unlock()
		return errSessionNotFound
	}
	h.deleting[id] = true
	defer func() {
		h.mu.Lock()
		delete(h.deleting, id)
		h.mu.Unlock()
	}()
	if ms, open := h.byID[id]; open {
		if ms.readOnly {
			path := ms.path
			h.mu.Unlock()
			if path == "" {
				return errSessionLocked
			}
			locked, err := h.locker.TryAcquire(path)
			if err != nil {
				return err
			}
			if !locked {
				return errSessionLocked
			}

			h.mu.Lock()
			cur, stillOpen := h.byID[id]
			if !stillOpen {
				h.mu.Unlock()
				h.locker.Release(path)
				return errSessionNotFound
			}
			delete(h.byID, id)
			if cur.path != "" {
				delete(h.pathToID, filepath.Clean(cur.path))
			}
			delete(h.idToPath, id)
			h.listValid = false
			h.listGen++
			h.mu.Unlock()

			if cur.readOnly {
				cur.close(nil)
				rmErr := os.Remove(path)
				h.locker.Release(path)
				_ = os.Remove(LockPath(path))
				if rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
					return rmErr
				}
				return nil
			}
			cur.close(h.locker)
			if cur.path != "" {
				if err := os.Remove(cur.path); err != nil && !errors.Is(err, os.ErrNotExist) {
					return err
				}
				_ = os.Remove(LockPath(cur.path))
			}
			return nil
		}
		path := ms.path
		delete(h.byID, id)
		if path != "" {
			delete(h.pathToID, filepath.Clean(path))
		}
		delete(h.idToPath, id)
		h.listValid = false
		h.listGen++
		h.mu.Unlock()

		ms.close(h.locker)
		if path != "" {
			if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			_ = os.Remove(LockPath(path))
		}
		return nil
	}
	indexedPath := h.idToPath[id]
	h.mu.Unlock()

	sessionPath := ""
	if indexedPath != "" {
		if _, err := os.Stat(indexedPath); err == nil {
			sessionPath = indexedPath
		}
	}
	if sessionPath == "" {
		all, err := h.listAllCached()
		if err != nil {
			return err
		}
		for _, info := range all {
			if info.ID == id {
				sessionPath = info.Path
				break
			}
		}
	}
	if sessionPath == "" {
		return errSessionNotFound
	}

	locked, err := h.locker.TryAcquire(sessionPath)
	if err != nil {
		return err
	}
	if !locked {
		return errSessionLocked
	}
	rmErr := os.Remove(sessionPath)
	h.locker.Release(sessionPath)
	_ = os.Remove(LockPath(sessionPath))
	if rmErr != nil {
		if errors.Is(rmErr, os.ErrNotExist) {
			h.mu.Lock()
			delete(h.idToPath, id)
			delete(h.pathToID, filepath.Clean(sessionPath))
			h.listValid = false
			h.listGen++
			h.mu.Unlock()
			return errSessionNotFound
		}
		return rmErr
	}

	h.mu.Lock()
	delete(h.idToPath, id)
	delete(h.pathToID, filepath.Clean(sessionPath))
	h.listValid = false
	h.listGen++
	h.mu.Unlock()
	return nil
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

// ReloadSummary reports how many open sessions were reloaded or skipped after a package change.
type ReloadSummary struct {
	Reloaded int      `json:"reloaded"`
	Skipped  int      `json:"skipped"`
	Errors   []string `json:"errors,omitempty"`
}

// ReloadSessions reloads extensions/skills/commands in idle writable sessions matching scopeCWD
// (or all open sessions when scopeCWD is empty).
func (h *SessionHub) ReloadSessions(ctx context.Context, scopeCWD string) ReloadSummary {
	cleanScope := ""
	if strings.TrimSpace(scopeCWD) != "" {
		cleanScope = filepath.Clean(scopeCWD)
	}
	h.mu.RLock()
	targets := make([]*managedSession, 0, len(h.byID))
	for _, ms := range h.byID {
		if cleanScope != "" && filepath.Clean(ms.cwd) != cleanScope {
			continue
		}
		targets = append(targets, ms)
	}
	h.mu.RUnlock()

	var summary ReloadSummary
	for _, ms := range targets {
		if ms.readOnly {
			summary.Skipped++
			continue
		}
		sess := ms.liveSession()
		if sess == nil {
			summary.Skipped++
			continue
		}
		ms.mu.Lock()
		running := ms.running
		ms.mu.Unlock()
		if running || sess.IsStreaming() || sess.IsCompacting() {
			summary.Skipped++
			continue
		}
		if err := sess.Reload(ctx); err != nil {
			summary.Errors = append(summary.Errors, fmt.Sprintf("%s: %v", ms.id, err))
			continue
		}
		summary.Reloaded++
		cmds := sess.SlashCommands()
		if cmds == nil {
			cmds = []extension.SlashCommandInfo{}
		}
		ms.broadcast("session_reloaded", map[string]any{"commands": cmds})
		ms.broadcast("session_meta", ms.metaPayload(sess))
	}
	return summary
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
	h.listByPath = nil
	h.listValid = false
	h.listGen++
	h.mu.Unlock()
	for _, ms := range all {
		ms.close(h.locker)
	}
}

func (h *SessionHub) invalidateList() {
	h.mu.Lock()
	h.listValid = false
	h.listGen++
	h.mu.Unlock()
}

// HasRunningCWD reports whether any open session bound to cwd is currently streaming or compacting.
func (h *SessionHub) HasRunningCWD(cwd string) bool {
	h.mu.RLock()
	matches := make([]*managedSession, 0)
	for _, ms := range h.byID {
		if pathsEqual(ms.cwd, cwd) {
			matches = append(matches, ms)
		}
	}
	h.mu.RUnlock()

	for _, ms := range matches {
		ms.mu.Lock()
		running := ms.running
		sess := ms.sess
		ms.mu.Unlock()
		if running {
			return true
		}
		if sess != nil && (sess.IsStreaming() || sess.IsCompacting()) {
			return true
		}
	}
	return false
}

// CloseByCWD closes and removes all open managedSessions bound to cwd, returning their IDs.
func (h *SessionHub) CloseByCWD(cwd string) []string {
	h.mu.Lock()
	var toClose []*managedSession
	var ids []string
	for id, ms := range h.byID {
		if pathsEqual(ms.cwd, cwd) {
			toClose = append(toClose, ms)
			ids = append(ids, id)
			delete(h.byID, id)
			delete(h.idToPath, id)
			if ms.path != "" {
				delete(h.pathToID, filepath.Clean(ms.path))
			}
		}
	}
	if len(toClose) > 0 {
		h.listValid = false
		h.listGen++
	}
	h.mu.Unlock()

	for _, ms := range toClose {
		ms.close(h.locker)
	}
	return ids
}

// ListIDsByCWD returns all unique session IDs (both persisted and open) bound to cwd.
func (h *SessionHub) ListIDsByCWD(cwd string) ([]string, error) {
	seen := make(map[string]bool)
	var ids []string
	add := func(id string) {
		if id != "" && !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}

	infos, err := h.listAllCached()
	if err != nil {
		return nil, err
	}
	for _, info := range infos {
		if pathsEqual(info.CWD, cwd) {
			add(info.ID)
		}
	}

	h.mu.RLock()
	for _, ms := range h.byID {
		if pathsEqual(ms.cwd, cwd) {
			add(ms.id)
		}
	}
	h.mu.RUnlock()
	return ids, nil
}

// ForkSessionRequest describes the payload accepted by POST /api/sessions/{id}/fork.
type ForkSessionRequest struct {
	CWD            string `json:"cwd,omitempty"`
	CreateWorktree *struct {
		WorkspaceID string `json:"workspaceId"`
		Branch      string `json:"branch"`
		BaseBranch  string `json:"baseBranch,omitempty"`
	} `json:"createWorktree,omitempty"`
	UncommittedMode string `json:"uncommittedMode,omitempty"` // "" | "clean" | "copy"
}

// Fork creates a new writable session in targetCWD by replaying the active branch of srcMS
func describeGitBranch(ctx context.Context, dir string) string {
	b := strings.TrimSpace(gitBranch(ctx, dir))
	if b != "" && b != "HEAD" {
		return b
	}
	if sha, err := runGit(ctx, dir, "rev-parse", "--short", "HEAD"); err == nil {
		if trimmed := strings.TrimSpace(sha); trimmed != "" {
			return "detached@" + trimmed
		}
	}
	return "unknown"
}

func buildForkHandoffNotice(sourceBranch, sourceCWD, targetBranch, targetCWD, effectiveMode string, createdNewWorktree bool) string {
	var stateNote string
	switch {
	case createdNewWorktree && effectiveMode == "copy":
		stateNote = "Uncommitted tracked and untracked changes from the source checkout were copied into this worktree (the original checkout was left untouched)."
	case createdNewWorktree:
		stateNote = "This new worktree started cleanly at HEAD without carrying over uncommitted changes from the source checkout."
	default:
		stateNote = "This is an existing checkout whose branch, HEAD, or working tree files may differ from the source checkout; re-read files or check git status before assuming prior file contents match."
	}
	return fmt.Sprintf(
		"[Automatic microPi-Desktop notice: This session was forked from %s (%s) to %s (%s). %s All tools (read, edit, write, bash, grep, find, ls) now execute in %s (branch %s) with a fresh shell state (prior cd/env/background jobs do not carry over). Any absolute paths under %s mentioned earlier refer to the previous checkout; use paths relative to %s and do not modify files in %s. Do not reply to this notice as a user request; continue the user's next instruction in the new worktree.]",
		sourceBranch, sourceCWD, targetBranch, targetCWD,
		stateNote,
		targetCWD, targetBranch,
		sourceCWD, targetCWD, sourceCWD,
	)
}

// Fork clones the active root-to-leaf branch of srcMS into a fresh session bound to targetCWD
// via *coding.SessionManager APIs, optionally appending a worktree-fork-handoff notice.
func (h *SessionHub) Fork(ctx context.Context, srcMS *managedSession, targetCWD, effectiveMode string, createdNewWorktree bool) (*managedSession, error) {
	targetSvcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{
		CWD:                   targetCWD,
		AgentDir:              h.agentDir,
		ResourceLoaderOptions: micropiext.DesktopResourceLoaderOptions(targetCWD, h.agentDir),
	})
	if err != nil {
		return nil, err
	}

	destSM, err := coding.SessionManagerFor(targetSvcs, coding.SessionStartOptions{})
	if err != nil {
		targetSvcs.Close()
		return nil, err
	}

	destPath := destSM.Path()
	lockHeld := false
	if destPath != "" {
		locked, lockErr := h.locker.TryAcquire(destPath)
		if lockErr != nil || !locked {
			targetSvcs.Close()
			return nil, errors.New("could not lock forked session file")
		}
		lockHeld = true
	}

	var createdSess *coding.Session
	cleanup := func() {
		if createdSess != nil {
			_ = createdSess.Close()
		}
		if lockHeld && destPath != "" {
			h.locker.Release(destPath)
		}
		targetSvcs.Close()
		if destPath != "" {
			_ = os.Remove(destPath)
			_ = os.Remove(LockPath(destPath))
		}
	}

	hasPersistedFile := false
	if srcMS.path != "" {
		if st, statErr := os.Stat(srcMS.path); statErr == nil && !st.IsDir() {
			hasPersistedFile = true
		}
	}

	var (
		srcProvider string
		srcModelID  string
		srcThinking string
		srcName     string
	)
	targetBranch := gitBranch(ctx, targetCWD)
	targetBranchLabel := describeGitBranch(ctx, targetCWD)

	if hasPersistedFile {
		srcSM, loadErr := coding.LoadSessionFile(srcMS.path)
		if loadErr != nil {
			cleanup()
			return nil, loadErr
		}
		for _, entry := range srcSM.GetBranch() {
			if err := destSM.AppendEntry(entry); err != nil {
				cleanup()
				return nil, err
			}
		}
		sctx := srcSM.BuildSessionContext()
		idx := len(sctx.Messages) - 1
		for idx >= 0 && sctx.Messages[idx].ToolResult != nil {
			idx--
		}
		isFailedOrAborted := idx >= 0 && sctx.Messages[idx].Assistant != nil &&
			(sctx.Messages[idx].Assistant.StopReason == ai.StopReasonError || sctx.Messages[idx].Assistant.StopReason == ai.StopReasonAborted)
		if len(sctx.Messages) > 0 && !isFailedOrAborted {
			sourceBranch := "deleted"
			if !srcMS.cwdMissing {
				sourceBranch = describeGitBranch(ctx, srcMS.cwd)
			}
			noticeText := buildForkHandoffNotice(sourceBranch, srcMS.cwd, targetBranchLabel, targetCWD, effectiveMode, createdNewWorktree)
			details := map[string]any{
				"sourceSessionId":    srcMS.id,
				"sourceSessionPath":  srcMS.path,
				"sourceCwd":          srcMS.cwd,
				"sourceBranch":       sourceBranch,
				"targetCwd":          targetCWD,
				"targetBranch":       targetBranchLabel,
				"uncommittedMode":    effectiveMode,
				"createdNewWorktree": createdNewWorktree,
			}
			if _, err := destSM.AppendCustomMessageEntry("worktree-fork-handoff", noticeText, true, details); err != nil {
				cleanup()
				return nil, err
			}
		}
		sourceName := srcSM.GetSessionName()
		if sourceName != "" && targetBranch != "" && !strings.HasSuffix(sourceName, " ("+targetBranch+")") {
			if _, err := destSM.AppendSessionInfo(fmt.Sprintf("%s (%s)", sourceName, targetBranch)); err != nil {
				cleanup()
				return nil, err
			}
		}
	} else {
		if live := srcMS.liveSession(); live != nil {
			if m := live.Model(); m != nil && m.ID != "" && !(m.ID == "unknown" && m.ProviderID() == "unknown") {
				srcProvider = m.ProviderID()
				srcModelID = m.ID
			}
			srcThinking = string(live.ThinkingLevel())
			srcName = live.SessionName()
		} else {
			srcMS.mu.Lock()
			srcName = srcMS.previewName
			srcThinking = srcMS.previewThinking
			if srcMS.previewModel != nil {
				srcProvider, _ = srcMS.previewModel["provider"].(string)
				srcModelID, _ = srcMS.previewModel["id"].(string)
			}
			srcMS.mu.Unlock()
		}
	}

	res, err := coding.CreateAgentSessionFromServices(coding.CreateAgentSessionFromServicesOptions{
		Services:       targetSvcs,
		SessionManager: destSM,
	})
	if err != nil {
		cleanup()
		return nil, err
	}
	createdSess = res.Session

	if !hasPersistedFile {
		if srcProvider != "" && srcModelID != "" {
			if reg := res.Session.ModelRegistry(); reg != nil {
				if m := reg.Find(srcProvider, srcModelID); m != nil {
					_ = res.Session.SetModel(m)
				}
			}
		}
		if srcThinking != "" {
			_ = res.Session.SetThinkingLevel(ai.ModelThinkingLevel(srcThinking))
		}
		if srcName != "" {
			name := srcName
			if targetBranch != "" && !strings.HasSuffix(name, " ("+targetBranch+")") {
				name = fmt.Sprintf("%s (%s)", name, targetBranch)
			}
			_, _ = destSM.AppendSessionInfo(name)
		}
	}

	if !checksDefaultEnabled(h.agentDir, res.Session.CWD()) {
		res.Session.SetChecksEnabled(false)
	}
	newMS := newManagedSession(res.Session.ID(), destPath, res.Session.CWD(), false)
	newMS.services = targetSvcs
	newMS.sess = res.Session
	_ = res.Session.BindExtensions(context.Background(), coding.ExtensionBindings{
		UIContext: newMS.ui,
		Mode:      extension.ModeRPC,
	})
	newMS.startPumps(res.Session)
	close(newMS.hydrateDone)

	h.mu.Lock()
	h.byID[newMS.id] = newMS
	if destPath != "" {
		cleanPath := filepath.Clean(destPath)
		h.pathToID[cleanPath] = newMS.id
		h.idToPath[newMS.id] = cleanPath
	}
	h.listValid = false
	h.listGen++
	h.mu.Unlock()
	return newMS, nil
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

func (s *Server) handleSessionDelete(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if err := s.hub.Delete(id); err != nil {
		switch {
		case errors.Is(err, errSessionNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, errSessionLocked):
			writeError(w, http.StatusLocked, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}
	if err := s.state.RemoveSessionMeta(id); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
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
	if ms.cwdMissing {
		writeErrorCode(w, http.StatusLocked, "cwd_missing", "session working directory no longer exists (read-only)")
		return nil, nil, false
	}
	if ms.readOnly {
		writeErrorCode(w, http.StatusLocked, "cli_locked", "session is currently active in upi CLI (read-only)")
		return nil, nil, false
	}
	sess, err := ms.waitHydrated(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return nil, nil, false
	}
	if sess == nil {
		writeErrorCode(w, http.StatusLocked, "cli_locked", "session is not writable")
		return nil, nil, false
	}
	return ms, sess, true
}

func (s *Server) handleSessionFork(w http.ResponseWriter, r *http.Request) {
	var req ForkSessionRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	effectiveMode := strings.TrimSpace(req.UncommittedMode)
	if effectiveMode == "" {
		effectiveMode = "clean"
	}
	if effectiveMode != "clean" && effectiveMode != "copy" {
		writeError(w, http.StatusBadRequest, "unsupported uncommittedMode; expected \"clean\" or \"copy\"")
		return
	}
	hasCWD := strings.TrimSpace(req.CWD) != ""
	hasWT := req.CreateWorktree != nil
	if hasCWD == hasWT {
		writeError(w, http.StatusBadRequest, "exactly one of cwd or createWorktree must be provided")
		return
	}

	ms, err := s.hub.Open(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	ms.mu.Lock()
	running := ms.running
	sess := ms.sess
	ms.mu.Unlock()
	if running {
		writeErrorCode(w, http.StatusConflict, "session_running", "cannot fork session while it is running")
		return
	}
	if !ms.readOnly && !ms.cwdMissing && sess == nil {
		var hydrateErr error
		sess, hydrateErr = ms.waitHydrated(r.Context())
		if hydrateErr != nil {
			writeError(w, http.StatusInternalServerError, hydrateErr.Error())
			return
		}
		ms.mu.Lock()
		running = ms.running
		ms.mu.Unlock()
	}
	if running || (sess != nil && (sess.IsStreaming() || sess.IsCompacting())) {
		writeErrorCode(w, http.StatusConflict, "session_running", "cannot fork session while it is running")
		return
	}
	if effectiveMode == "copy" && (!hasWT || ms.cwdMissing) {
		writeError(w, http.StatusBadRequest, "uncommittedMode \"copy\" requires createWorktree and an existing source directory")
		return
	}

	var (
		targetCWD       string
		createdWT       *WorktreeLink
		cleanupWorktree func()
	)
	if hasWT {
		ws, ok := s.state.GetWorkspace(strings.TrimSpace(req.CreateWorktree.WorkspaceID))
		if !ok {
			writeError(w, http.StatusNotFound, "workspace not found")
			return
		}
		branch := strings.TrimSpace(req.CreateWorktree.Branch)
		if branch != "" {
			if err := validateGitRef(branch); err != nil {
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
		}
		baseBranch := strings.TrimSpace(req.CreateWorktree.BaseBranch)
		if baseBranch != "" {
			if err := validateGitRef(baseBranch); err != nil {
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
		}

		gl := workspaceGitLock(ws.Path)
		gl.Lock()

		if !ms.cwdMissing {
			belongs := pathsEqual(ms.cwd, ws.Path)
			if !belongs {
				wts, _ := cachedWorktreesForWorkspaceLocked(r.Context(), s.state, s.agentDir, ws, false)
				for _, wt := range wts {
					if pathsEqual(ms.cwd, wt.Path) {
						belongs = true
						break
					}
				}
			}
			if !belongs {
				gl.Unlock()
				writeError(w, http.StatusBadRequest, "source session does not belong to target workspace")
				return
			}
		}

		if branch == "" {
			branch = allocateUniqueWorktreeBranch(r.Context(), ws.Path)
		}
		baseRef := baseBranch
		if baseRef == "" {
			sourceBaseDir := ms.cwd
			if ms.cwdMissing {
				sourceBaseDir = ws.Path
			}
			sha, shaErr := resolveHeadCommitSHA(r.Context(), sourceBaseDir)
			if shaErr != nil {
				gl.Unlock()
				writeError(w, http.StatusBadRequest, shaErr.Error())
				return
			}
			baseRef = sha
		}
		wtDir := allocateWorktreeDir(s.agentDir, ws.Path, branch)
		if err := os.MkdirAll(filepath.Dir(wtDir), 0o755); err != nil {
			gl.Unlock()
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		_, preBranchErr := runGit(r.Context(), ws.Path, "show-ref", "--verify", "--quiet", "refs/heads/"+branch)
		branchExistedBefore := preBranchErr == nil
		if out, gitErr := runGit(r.Context(), ws.Path, "worktree", "add", "-b", branch, wtDir, baseRef); gitErr != nil {
			if !branchExistedBefore {
				_, _ = runGit(context.Background(), ws.Path, "worktree", "remove", "--force", wtDir)
				_, _ = runGit(context.Background(), ws.Path, "branch", "-D", branch)
			}
			gl.Unlock()
			writeError(w, http.StatusBadRequest, fmt.Sprintf("git worktree add failed: %s", strings.TrimSpace(out)))
			return
		}
		cleanupWorktreeLocked := func() {
			_, _ = runGit(context.Background(), ws.Path, "worktree", "remove", "--force", wtDir)
			if !branchExistedBefore {
				_, _ = runGit(context.Background(), ws.Path, "branch", "-D", branch)
			}
			_ = s.state.RemoveWorktreeRecord(wtDir)
			invalidateWorktreeCache(s.state, ws.ID)
		}
		cleanupWorktree = func() {
			gl.Lock()
			defer gl.Unlock()
			cleanupWorktreeLocked()
		}
		if effectiveMode == "copy" {
			if err := copyUncommittedChanges(r.Context(), ms.cwd, wtDir); err != nil {
				cleanupWorktreeLocked()
				gl.Unlock()
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
		}
		link := WorktreeLink{
			WorkspaceID: ws.ID,
			Branch:      branch,
			BaseBranch:  baseBranch,
			Path:        wtDir,
			CreatedAt:   time.Now().UTC(),
		}
		if err := s.state.RecordWorktree(link); err != nil {
			cleanupWorktreeLocked()
			gl.Unlock()
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		invalidateWorktreeCache(s.state, ws.ID)
		gl.Unlock()
		createdWT = &link
		targetCWD = wtDir
	} else {
		reqCWD := filepath.Clean(strings.TrimSpace(req.CWD))
		if st, statErr := os.Stat(reqCWD); statErr != nil || !st.IsDir() {
			writeError(w, http.StatusBadRequest, "target cwd does not exist or is not a directory")
			return
		}
		targetCWD = reqCWD
	}

	newMS, forkErr := s.hub.Fork(r.Context(), ms, targetCWD, effectiveMode, hasWT)
	if forkErr != nil {
		if cleanupWorktree != nil {
			cleanupWorktree()
		}
		writeError(w, http.StatusInternalServerError, forkErr.Error())
		return
	}
	resp := map[string]any{
		"session": newMS.detailPayload(),
	}
	if createdWT != nil {
		resp["worktree"] = createdWT
	}
	writeJSON(w, http.StatusCreated, resp)
}

func decodeChatInput(w http.ResponseWriter, r *http.Request) (string, []ai.ImageContent, int, string) {
	r.Body = http.MaxBytesReader(w, r.Body, maxChatInputBodyBytes)
	var req struct {
		Prompt string            `json:"prompt"`
		Text   string            `json:"text"`
		Images []ai.ImageContent `json:"images"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return "", nil, http.StatusRequestEntityTooLarge, "request body too large"
		}
		return "", nil, http.StatusBadRequest, "invalid json body"
	}
	text := req.Prompt
	if text == "" {
		text = req.Text
	}
	var images []ai.ImageContent
	if len(req.Images) > 0 {
		images = make([]ai.ImageContent, 0, len(req.Images))
		for _, img := range req.Images {
			mime := strings.ToLower(strings.TrimSpace(img.MimeType))
			if !allowedImageMIMEs[mime] {
				return "", nil, http.StatusBadRequest, "unsupported image mimeType"
			}
			data := strings.TrimSpace(img.Data)
			if data == "" {
				return "", nil, http.StatusBadRequest, "image data is required"
			}
			if _, err := base64.StdEncoding.DecodeString(data); err != nil {
				return "", nil, http.StatusBadRequest, "invalid base64 image data"
			}
			images = append(images, ai.ImageContent{Data: data, MimeType: mime})
		}
	}
	if text == "" && len(images) == 0 {
		return "", nil, http.StatusBadRequest, "prompt or images is required"
	}
	return text, images, 0, ""
}

func (s *Server) handleSessionPrompt(w http.ResponseWriter, r *http.Request) {
	ms, sess, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	text, images, status, errMsg := decodeChatInput(w, r)
	if status != 0 {
		writeError(w, status, errMsg)
		return
	}
	var opts []*coding.PromptOptions
	if len(images) > 0 {
		opts = []*coding.PromptOptions{{Images: images}}
	}
	go func() {
		if err := sess.Prompt(context.Background(), text, opts...); err != nil {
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
	text, images, status, errMsg := decodeChatInput(w, r)
	if status != 0 {
		writeError(w, status, errMsg)
		return
	}
	sess.QueueSteer(text, images)
	writeJSON(w, http.StatusOK, map[string]any{"queued": "steer"})
}

func (s *Server) handleSessionFollowUp(w http.ResponseWriter, r *http.Request) {
	_, sess, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	text, images, status, errMsg := decodeChatInput(w, r)
	if status != 0 {
		writeError(w, status, errMsg)
		return
	}
	sess.QueueFollowUp(text, images)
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

func (s *Server) handleSessionRetry(w http.ResponseWriter, r *http.Request) {
	ms, sess, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	ms.mu.Lock()
	running := ms.running
	ms.mu.Unlock()
	if running || sess.IsStreaming() || sess.IsCompacting() {
		writeError(w, http.StatusBadRequest, "session is currently busy")
		return
	}
	msgs := sess.Messages()
	idx := len(msgs) - 1
	for idx >= 0 && msgs[idx].ToolResult != nil {
		idx--
	}
	if idx < 0 || msgs[idx].Assistant == nil {
		writeError(w, http.StatusBadRequest, "no retryable failed turn")
		return
	}
	last := msgs[idx].Assistant
	if last.StopReason != ai.StopReasonError && last.StopReason != ai.StopReasonAborted {
		writeError(w, http.StatusBadRequest, "last turn is not a failed or aborted response")
		return
	}
	hasContinuable := false
	for _, m := range msgs[:idx] {
		if m.System == nil {
			hasContinuable = true
			break
		}
	}
	if !hasContinuable {
		writeError(w, http.StatusBadRequest, "no preceding message to retry")
		return
	}
	go func() {
		if err := sess.RetryLast(context.Background()); err != nil {
			ms.broadcast("prompt_error", map[string]string{"error": err.Error()})
		}
	}()
	writeJSON(w, http.StatusAccepted, map[string]any{"accepted": true})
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
	ms, err := s.hub.Open(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	if ms.readOnly && !ms.cwdMissing {
		writeErrorCode(w, http.StatusLocked, "cli_locked", "session is currently active in upi CLI (read-only)")
		return
	}
	var req struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	if ms.cwdMissing {
		if ms.path == "" {
			writeError(w, http.StatusBadRequest, "cannot rename unpersisted session with missing directory")
			return
		}
		if s.hub.locker != nil {
			locked, lockErr := s.hub.locker.TryAcquire(ms.path)
			if lockErr != nil {
				writeError(w, http.StatusInternalServerError, lockErr.Error())
				return
			}
			if !locked {
				writeErrorCode(w, http.StatusLocked, "cli_locked", "session is currently active in upi CLI (read-only)")
				return
			}
			defer s.hub.locker.Release(ms.path)
		}
		sm, err := coding.LoadSessionFile(ms.path)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		if _, err := sm.AppendSessionInfo(req.Name); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		newName := sm.GetSessionName()
		ms.mu.Lock()
		ms.previewName = newName
		ms.mu.Unlock()
		s.hub.invalidateList()
		writeJSON(w, http.StatusOK, map[string]any{"name": newName})
		return
	}
	sess, err := ms.waitHydrated(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if sess == nil {
		writeErrorCode(w, http.StatusLocked, "cli_locked", "session is not writable")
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
	checksSnap := coding.ChecksSnapshot{Diagnostics: []coding.CheckDiagnostic{}}
	if sess := ms.liveSession(); sess != nil {
		jobs = sess.JobsSnapshot()
		checksEnabled = sess.ChecksEnabled()
		checksBusy = sess.ChecksBusy()
		checksSnap = normalizeChecksSnapshot(sess.ChecksSnapshot())
	}
	if jobs == nil {
		jobs = []coding.JobSnapshot{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"jobs":          jobs,
		"checksEnabled": checksEnabled,
		"checksBusy":    checksBusy,
		"checks":        checksSnap,
	})
}

func (s *Server) handleSessionChecks(w http.ResponseWriter, r *http.Request) {
	ms, err := s.hub.Open(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	snap := coding.ChecksSnapshot{Diagnostics: []coding.CheckDiagnostic{}}
	if sess := ms.liveSession(); sess != nil {
		snap = normalizeChecksSnapshot(sess.ChecksSnapshot())
	}
	writeJSON(w, http.StatusOK, snap)
}

func extractChecksEnabled(settings map[string]any) (bool, bool) {
	if settings == nil {
		return false, false
	}
	checksMap, ok := settings["checks"].(map[string]any)
	if !ok {
		return false, false
	}
	enabled, ok := checksMap["enabled"].(bool)
	return enabled, ok
}

func checksDefaultEnabled(agentDir, cwd string) bool {
	enabled := true
	if obj, err := readJSONObject(filepath.Join(agentDir, "settings.json")); err == nil {
		if v, ok := extractChecksEnabled(obj); ok {
			enabled = v
		}
	}
	if strings.TrimSpace(cwd) != "" {
		if obj, err := readJSONObject(filepath.Join(coding.ProjectConfigDir(cwd), "settings.json")); err == nil {
			if v, ok := extractChecksEnabled(obj); ok {
				enabled = v
			}
		}
	}
	return enabled
}

// SetChecksEnabledForCWD updates background checks on all live writable sessions (or those matching cwd when non-empty).
func (h *SessionHub) SetChecksEnabledForCWD(cwd string, enabled bool) {
	cleanCWD := ""
	if strings.TrimSpace(cwd) != "" {
		cleanCWD = filepath.Clean(cwd)
	}
	h.mu.RLock()
	targets := make([]*managedSession, 0, len(h.byID))
	for _, ms := range h.byID {
		if ms.readOnly {
			continue
		}
		if cleanCWD != "" && filepath.Clean(ms.cwd) != cleanCWD {
			continue
		}
		targets = append(targets, ms)
	}
	h.mu.RUnlock()

	for _, ms := range targets {
		if sess := ms.liveSession(); sess != nil {
			sess.SetChecksEnabled(enabled)
		}
	}
}

// ReloadSettingsForCWD reloads settings.json on all live writable sessions (or those matching cwd when non-empty)
// and broadcasts updated session metadata (including the live compaction threshold).
func (h *SessionHub) ReloadSettingsForCWD(cwd string) {
	cleanCWD := ""
	if strings.TrimSpace(cwd) != "" {
		cleanCWD = filepath.Clean(cwd)
	}
	h.mu.RLock()
	targets := make([]*managedSession, 0, len(h.byID))
	for _, ms := range h.byID {
		if ms.readOnly {
			continue
		}
		if cleanCWD != "" && filepath.Clean(ms.cwd) != cleanCWD {
			continue
		}
		targets = append(targets, ms)
	}
	h.mu.RUnlock()

	for _, ms := range targets {
		if sess := ms.liveSession(); sess != nil {
			sess.ReloadSettings()
			ms.broadcast("session_meta", ms.metaPayload(sess))
		}
	}
}

func (s *Server) handleSessionChecksSet(w http.ResponseWriter, r *http.Request) {
	_, sess, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	var req struct {
		Enabled *bool `json:"enabled"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	if req.Enabled == nil {
		writeError(w, http.StatusBadRequest, "enabled is required")
		return
	}
	enabled := *req.Enabled
	snap := normalizeChecksSnapshot(sess.SetChecksEnabled(enabled))

	if settingsPath, err := s.settingsFilePath("global", ""); err == nil {
		s.settingsMu.Lock()
		if cur, err := readJSONObject(settingsPath); err == nil {
			deepMergeMap(cur, map[string]any{"checks": map[string]any{"enabled": enabled}})
			_ = writeJSONObject(settingsPath, cur, 0o600)
		}
		s.settingsMu.Unlock()
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"checksEnabled": snap.Enabled,
		"checksBusy":    snap.Busy,
		"checks":        snap,
	})
}

func (s *Server) handleSessionAutoApprove(w http.ResponseWriter, r *http.Request) {
	ms, _, ok := s.requireWritableSession(w, r)
	if !ok {
		return
	}
	var req struct {
		Enabled *bool `json:"enabled"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	if req.Enabled == nil {
		writeError(w, http.StatusBadRequest, "enabled is required")
		return
	}
	enabled := ms.ui.SetAutoApprove(*req.Enabled)
	writeJSON(w, http.StatusOK, map[string]any{
		"autoApprove": enabled,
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

	var writeMu sync.Mutex
	_ = conn.SetReadDeadline(time.Now().Add(wsPongWait))
	conn.SetPongHandler(func(string) error {
		return conn.SetReadDeadline(time.Now().Add(wsPongWait))
	})

	// Send initial snapshot immediately upon subscribe unless caller already fetched REST detail.
	if r.URL.Query().Get("snapshot") != "0" {
		writeMu.Lock()
		_ = conn.SetWriteDeadline(time.Now().Add(wsWriteWait))
		writeErr := conn.WriteJSON(wsEnvelope{Type: "snapshot", Payload: ms.detailPayload()})
		writeMu.Unlock()
		if writeErr != nil {
			return
		}
	} else if r.URL.Query().Get("meta") == "1" {
		if sess := ms.liveSession(); sess != nil {
			writeMu.Lock()
			_ = conn.SetWriteDeadline(time.Now().Add(wsWriteWait))
			writeErr := conn.WriteJSON(wsEnvelope{Type: "session_meta", Payload: ms.metaPayload(sess)})
			writeMu.Unlock()
			if writeErr != nil {
				return
			}
		}
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(wsPingInterval)
		defer ticker.Stop()
		writeFrame := func(raw []byte) bool {
			writeMu.Lock()
			_ = conn.SetWriteDeadline(time.Now().Add(wsWriteWait))
			writeErr := conn.WriteMessage(websocket.TextMessage, raw)
			writeMu.Unlock()
			if writeErr != nil {
				_ = conn.Close()
				return false
			}
			return true
		}
		for {
			// Always deliver critical UI/control events before streaming deltas.
			select {
			case <-sub.closed:
				return
			case raw := <-sub.priority:
				if !writeFrame(raw) {
					return
				}
				continue
			default:
			}
			select {
			case <-sub.closed:
				return
			case raw := <-sub.priority:
				if !writeFrame(raw) {
					return
				}
			case raw := <-sub.ch:
				if !writeFrame(raw) {
					return
				}
			case <-ticker.C:
				writeMu.Lock()
				_ = conn.SetWriteDeadline(time.Now().Add(wsWriteWait))
				writeErr := conn.WriteMessage(websocket.PingMessage, nil)
				writeMu.Unlock()
				if writeErr != nil {
					_ = conn.Close()
					return
				}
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
