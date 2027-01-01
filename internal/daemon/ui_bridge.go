package daemon

import (
	"context"
	"maps"
	"math"
	"regexp"
	"sync"
	"time"

	"github.com/MichaelKinsy/PiG/coding/extension"
	"github.com/google/uuid"
)

var ansiEscapeRE = regexp.MustCompile(`\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07`)

func stripANSI(s string) string {
	return ansiEscapeRE.ReplaceAllString(s, "")
}

// UIWidgetState holds one extension widget rendered above or below the composer.
type UIWidgetState struct {
	Key       string   `json:"key"`
	Lines     []string `json:"lines"`
	Placement string   `json:"placement"` // "aboveEditor" | "belowEditor"
}

// UIRequest is a blocking dialog sent from an extension to connected frontend clients.
type UIRequest struct {
	ID          string                      `json:"id"`
	Kind        string                      `json:"kind"` // "select" | "confirm" | "input" | "editor" | "ask_questions"
	Title       string                      `json:"title"`
	Message     string                      `json:"message,omitempty"`
	Options     []string                    `json:"options,omitempty"`
	Questions   []extension.AskQuestionItem `json:"questions,omitempty"`
	Placeholder  *string                     `json:"placeholder,omitempty"`
	Prefill      *string                     `json:"prefill,omitempty"`
	TimeoutMs    *float64                    `json:"timeoutMs,omitempty"`
	RequireHuman bool                        `json:"requireHuman,omitempty"`
}

const (
	// DefaultNoSubscriberGrace is how long ask() waits for a WebSocket UI client
	// to connect before failing closed when no subscribers are attached.
	DefaultNoSubscriberGrace = 5 * time.Second
	// DefaultMaxDialogTimeout is the upper bound for blocking UI dialogs,
	// preventing unattended sessions from hanging indefinitely.
	DefaultMaxDialogTimeout = 10 * time.Minute
)

type requireHumanKey struct{}

// WithRequireHuman returns a context marking confirmation dialogs invoked with ctx
// as requiring explicit human interaction (never bypassed by AutoApprove or drained
// by SetAutoApprove).
func WithRequireHuman(ctx context.Context) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, requireHumanKey{}, true)
}

func requiresHumanFromContext(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	v, _ := ctx.Value(requireHumanKey{}).(bool)
	return v
}

// WebUIOption configures optional WebUIContext behavior.
type WebUIOption func(*WebUIContext)

// WithHasSubscribers registers a callback reporting whether at least one WebSocket
// UI client is currently attached to the session. When provided, blocking dialogs
// fail closed after the no-subscriber grace window if no client is connected.
func WithHasSubscribers(fn func() bool) WebUIOption {
	return func(u *WebUIContext) {
		u.hasSubscribers = fn
	}
}

// WithNoSubscriberGrace overrides how long ask() waits for a WebSocket client to
// connect before failing closed when hasSubscribers reports false.
func WithNoSubscriberGrace(d time.Duration) WebUIOption {
	return func(u *WebUIContext) {
		if d > 0 {
			u.noSubGrace = d
		}
	}
}

// WithMaxDialogTimeout overrides the maximum lifetime of a blocking UI dialog.
func WithMaxDialogTimeout(d time.Duration) WebUIOption {
	return func(u *WebUIContext) {
		if d > 0 {
			u.maxTimeout = d
		}
	}
}

// UIResponse is the answer sent back over WebSocket by a frontend client.
type UIResponse struct {
	ID        string                        `json:"id"`
	Cancelled bool                          `json:"cancelled,omitempty"`
	Value     string                        `json:"value,omitempty"`
	Confirmed bool                          `json:"confirmed,omitempty"`
	Answers   []extension.AskQuestionAnswer `json:"answers,omitempty"`
}

// UISnapshot is replayed to newly connected WebSocket clients so late-joining views stay in sync.
type UISnapshot struct {
	Title          string                   `json:"title,omitempty"`
	WorkingMessage *string                  `json:"workingMessage,omitempty"`
	WorkingVisible bool                     `json:"workingVisible"`
	AutoApprove    bool                     `json:"autoApprove"`
	Statuses       map[string]string        `json:"statuses"`
	Widgets        map[string]UIWidgetState `json:"widgets"`
	Pending        []UIRequest              `json:"pending"`
}

// WebUIContext bridges coding/extension.UIContext over the session WebSocket stream.
// TUI-only methods (Custom, RunRemoteOverlay) stay cleanly unsupported in v1.
type WebUIContext struct {
	extension.UIContext
	emit func(msgType string, payload any)

	mu              sync.Mutex
	title           string
	workingMsg      *string
	workingVisible  bool
	autoApprove     bool
	editorText      string
	statuses        map[string]string
	widgets         map[string]UIWidgetState
	pending         map[string]pendingUIDialog
	tuiNoticeIssued bool
	hasSubscribers  func() bool
	noSubGrace      time.Duration
	maxTimeout      time.Duration
}

type pendingUIDialog struct {
	req UIRequest
	ch  chan UIResponse
}

// NewWebUIContext creates a structured UIContext bridge emitting events through emit.
func NewWebUIContext(emit func(msgType string, payload any), opts ...WebUIOption) *WebUIContext {
	u := &WebUIContext{
		UIContext:      extension.NoopUIContext,
		emit:           emit,
		workingVisible: true,
		statuses:       make(map[string]string),
		widgets:        make(map[string]UIWidgetState),
		pending:        make(map[string]pendingUIDialog),
		noSubGrace:     DefaultNoSubscriberGrace,
		maxTimeout:     DefaultMaxDialogTimeout,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(u)
		}
	}
	return u
}

// AutoApprove reports whether confirmation dialogs are automatically approved for this session.
func (u *WebUIContext) AutoApprove() bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.autoApprove
}

// SetAutoApprove toggles per-session auto-approval for Confirm dialogs. When enabled,
// any currently pending confirm dialogs are immediately approved unless they require
// explicit human confirmation (RequireHuman).
func (u *WebUIContext) SetAutoApprove(enabled bool) bool {
	u.mu.Lock()
	u.autoApprove = enabled
	var toApprove []pendingUIDialog
	if enabled {
		for id, p := range u.pending {
			if p.req.Kind == "confirm" && !p.req.RequireHuman {
				toApprove = append(toApprove, p)
				delete(u.pending, id)
				select {
				case p.ch <- UIResponse{ID: p.req.ID, Confirmed: true}:
				default:
				}
			}
		}
	}
	u.mu.Unlock()

	for _, p := range toApprove {
		u.emit("ui_resolved", map[string]string{"id": p.req.ID, "reason": "auto_approved"})
	}
	u.emit("ui_auto_approve", map[string]bool{"enabled": enabled})
	return enabled
}

// Snapshot returns the current UI state for WebSocket reconnect replay.
func (u *WebUIContext) Snapshot() UISnapshot {
	u.mu.Lock()
	defer u.mu.Unlock()
	pending := make([]UIRequest, 0, len(u.pending))
	for _, p := range u.pending {
		pending = append(pending, p.req)
	}
	var wm *string
	if u.workingMsg != nil {
		v := *u.workingMsg
		wm = &v
	}
	return UISnapshot{
		Title:          u.title,
		WorkingMessage: wm,
		WorkingVisible: u.workingVisible,
		AutoApprove:    u.autoApprove,
		Statuses:       maps.Clone(u.statuses),
		Widgets:        maps.Clone(u.widgets),
		Pending:        pending,
	}
}

// Resolve delivers a client UIResponse to the waiting extension dialog call.
func (u *WebUIContext) Resolve(resp UIResponse) bool {
	u.mu.Lock()
	p, ok := u.pending[resp.ID]
	if ok {
		delete(u.pending, resp.ID)
		select {
		case p.ch <- resp:
		default:
		}
	}
	u.mu.Unlock()
	if !ok {
		return false
	}
	u.emit("ui_resolved", map[string]string{"id": resp.ID})
	return true
}

// CancelAll aborts all open dialogs (e.g. on session close).
func (u *WebUIContext) CancelAll() {
	u.mu.Lock()
	pending := u.pending
	u.pending = make(map[string]pendingUIDialog)
	for id, p := range pending {
		select {
		case p.ch <- UIResponse{ID: id, Cancelled: true}:
		default:
		}
	}
	u.mu.Unlock()
}

func (u *WebUIContext) dialogConfig() (hasSubFn func() bool, graceDur, maxTimeout time.Duration) {
	u.mu.Lock()
	hasSubFn = u.hasSubscribers
	graceDur = u.noSubGrace
	maxTimeout = u.maxTimeout
	u.mu.Unlock()
	if graceDur <= 0 {
		graceDur = DefaultNoSubscriberGrace
	}
	if maxTimeout <= 0 {
		maxTimeout = DefaultMaxDialogTimeout
	}
	return hasSubFn, graceDur, maxTimeout
}

func (u *WebUIContext) ask(ctx context.Context, req UIRequest) (UIResponse, error) {
	if requiresHumanFromContext(ctx) {
		req.RequireHuman = true
	}
	req.ID = uuid.NewString()
	ch := make(chan UIResponse, 1)
	u.mu.Lock()
	u.pending[req.ID] = pendingUIDialog{req: req, ch: ch}
	u.mu.Unlock()

	u.emit("ui_request", req)

	hasSubFn, graceDur, maxTimeout := u.dialogConfig()

	var timeoutDuration time.Duration
	if req.TimeoutMs != nil && *req.TimeoutMs > 0 {
		rawMs := *req.TimeoutMs
		maxMs := float64(maxTimeout) / float64(time.Millisecond)
		if math.IsInf(rawMs, 0) || (maxTimeout > 0 && rawMs >= maxMs) {
			timeoutDuration = maxTimeout
		} else {
			timeoutDuration = time.Duration(rawMs * float64(time.Millisecond))
		}
	} else if maxTimeout > 0 {
		timeoutDuration = maxTimeout
	}

	var timeoutCh <-chan time.Time
	if timeoutDuration > 0 {
		timer := time.NewTimer(timeoutDuration)
		defer timer.Stop()
		timeoutCh = timer.C
	}

	var (
		graceT  *time.Timer
		graceCh <-chan time.Time
		pollCh  <-chan time.Time
	)
	defer func() {
		if graceT != nil {
			graceT.Stop()
		}
	}()
	if hasSubFn != nil {
		if !hasSubFn() {
			graceT = time.NewTimer(graceDur)
			graceCh = graceT.C
		}
		pollInterval := graceDur / 4
		if pollInterval > 250*time.Millisecond {
			pollInterval = 250 * time.Millisecond
		}
		if pollInterval < time.Millisecond {
			pollInterval = time.Millisecond
		}
		pollT := time.NewTicker(pollInterval)
		defer pollT.Stop()
		pollCh = pollT.C
	}

	finishCancelled := func(reason string) (UIResponse, error) {
		if !u.removePending(req.ID) {
			select {
			case resp := <-ch:
				if resp.Cancelled {
					return UIResponse{}, context.Canceled
				}
				return resp, nil
			default:
			}
			return UIResponse{}, context.Canceled
		}
		u.emit("ui_resolved", map[string]string{"id": req.ID, "reason": reason})
		return UIResponse{}, context.Canceled
	}

	for {
		select {
		case resp := <-ch:
			if resp.Cancelled {
				return UIResponse{}, context.Canceled
			}
			return resp, nil
		case <-pollCh:
			if hasSubFn() {
				if graceT != nil {
					graceT.Stop()
					graceT = nil
					graceCh = nil
				}
			} else if graceCh == nil {
				graceT = time.NewTimer(graceDur)
				graceCh = graceT.C
			}
		case <-graceCh:
			graceT = nil
			graceCh = nil
			if !hasSubFn() {
				return finishCancelled("no_subscribers")
			}
		case <-timeoutCh:
			return finishCancelled("timeout")
		case <-ctx.Done():
			return finishCancelled("aborted")
		}
	}
}

func (u *WebUIContext) removePending(id string) bool {
	u.mu.Lock()
	_, ok := u.pending[id]
	if ok {
		delete(u.pending, id)
	}
	u.mu.Unlock()
	return ok
}

// Select asks the frontend to choose one option from options.
func (u *WebUIContext) Select(ctx context.Context, title string, options []string, opts extension.ExtensionUIDialogOptions) (string, error) {
	resp, err := u.ask(ctx, UIRequest{Kind: "select", Title: title, Options: options, TimeoutMs: opts.Timeout})
	if err != nil {
		return "", err
	}
	return resp.Value, nil
}

// Confirm asks the frontend for a yes/no confirmation. Confirmation dialogs called
// with a context tagged by WithRequireHuman are never auto-approved.
func (u *WebUIContext) Confirm(ctx context.Context, title, message string, opts extension.ExtensionUIDialogOptions) (bool, error) {
	requireHuman := requiresHumanFromContext(ctx)
	if !requireHuman && u.AutoApprove() {
		return true, nil
	}
	resp, err := u.ask(ctx, UIRequest{
		Kind:         "confirm",
		Title:        title,
		Message:      message,
		TimeoutMs:    opts.Timeout,
		RequireHuman: requireHuman,
	})
	if err != nil {
		return false, err
	}
	return resp.Confirmed, nil
}

// ConfirmHuman asks the frontend for a yes/no confirmation that always requires
// explicit human interaction, bypassing AutoApprove and SetAutoApprove draining.
func (u *WebUIContext) ConfirmHuman(ctx context.Context, title, message string, opts extension.ExtensionUIDialogOptions) (bool, error) {
	return u.Confirm(WithRequireHuman(ctx), title, message, opts)
}

// Input asks the frontend for single-line text input.
func (u *WebUIContext) Input(ctx context.Context, title, placeholder string, opts extension.ExtensionUIDialogOptions) (string, error) {
	ph := placeholder
	resp, err := u.ask(ctx, UIRequest{Kind: "input", Title: title, Placeholder: &ph, TimeoutMs: opts.Timeout})
	if err != nil {
		return "", err
	}
	return resp.Value, nil
}

// InputWithoutPlaceholder implements extension.PlaceholderOmitter.
func (u *WebUIContext) InputWithoutPlaceholder(ctx context.Context, title string, opts extension.ExtensionUIDialogOptions) (string, error) {
	resp, err := u.ask(ctx, UIRequest{Kind: "input", Title: title, TimeoutMs: opts.Timeout})
	if err != nil {
		return "", err
	}
	return resp.Value, nil
}

// Editor asks the frontend for multi-line text input.
func (u *WebUIContext) Editor(ctx context.Context, title, prefill string) (string, error) {
	pf := prefill
	resp, err := u.ask(ctx, UIRequest{Kind: "editor", Title: title, Prefill: &pf})
	if err != nil {
		return "", err
	}
	return resp.Value, nil
}

// EditorWithoutPrefill implements extension.PrefillOmitter.
func (u *WebUIContext) EditorWithoutPrefill(ctx context.Context, title string) (string, error) {
	resp, err := u.ask(ctx, UIRequest{Kind: "editor", Title: title})
	if err != nil {
		return "", err
	}
	return resp.Value, nil
}

// Notify forwards a toast notification to the frontend.
func (u *WebUIContext) Notify(message, kind string) {
	if kind == "" {
		kind = "info"
	}
	u.emit("ui_notify", map[string]string{"message": stripANSI(message), "kind": kind})
}

// SetStatus updates or clears a footer status pill.
func (u *WebUIContext) SetStatus(key, text string) {
	clean := stripANSI(text)
	u.mu.Lock()
	if clean == "" {
		delete(u.statuses, key)
	} else {
		u.statuses[key] = clean
	}
	u.mu.Unlock()
	u.emit("ui_status", map[string]string{"key": key, "text": clean})
}

// ClearStatus implements extension.StatusClearer.
func (u *WebUIContext) ClearStatus(key string) {
	u.mu.Lock()
	delete(u.statuses, key)
	u.mu.Unlock()
	u.emit("ui_status", map[string]any{"key": key, "text": nil})
}

// SetWorkingMessage sets the live shimmer status message while the agent runs.
func (u *WebUIContext) SetWorkingMessage(message string) {
	clean := stripANSI(message)
	u.mu.Lock()
	u.workingMsg = &clean
	vis := u.workingVisible
	u.mu.Unlock()
	u.emit("ui_working", map[string]any{"message": clean, "visible": vis})
}

// ClearWorkingMessage implements extension.WorkingMessageClearer.
func (u *WebUIContext) ClearWorkingMessage() {
	u.mu.Lock()
	u.workingMsg = nil
	vis := u.workingVisible
	u.mu.Unlock()
	u.emit("ui_working", map[string]any{"message": nil, "visible": vis})
}

// SetWorkingVisible controls visibility of the running shimmer indicator.
func (u *WebUIContext) SetWorkingVisible(visible bool) {
	u.mu.Lock()
	u.workingVisible = visible
	msg := u.workingMsg
	u.mu.Unlock()
	u.emit("ui_working", map[string]any{"message": msg, "visible": visible})
}

// SetWidget mounts or removes a text widget above or below the composer.
func (u *WebUIContext) SetWidget(key string, content []string, opts *extension.ExtensionWidgetOptions) {
	placement := "aboveEditor"
	if opts != nil && opts.Placement != "" {
		placement = string(opts.Placement)
	}
	u.mu.Lock()
	if content == nil {
		delete(u.widgets, key)
		u.mu.Unlock()
		u.emit("ui_widget", map[string]any{"key": key, "lines": nil})
		return
	}
	lines := make([]string, len(content))
	for i, line := range content {
		lines[i] = stripANSI(line)
	}
	w := UIWidgetState{Key: key, Lines: lines, Placement: placement}
	u.widgets[key] = w
	u.mu.Unlock()
	u.emit("ui_widget", w)
}

// SetTitle updates the displayed session title in the client.
func (u *WebUIContext) SetTitle(title string) {
	clean := stripANSI(title)
	u.mu.Lock()
	u.title = clean
	u.mu.Unlock()
	u.emit("ui_title", map[string]string{"title": clean})
}

// SetEditorText replaces the composer input text on connected clients.
func (u *WebUIContext) SetEditorText(text string) {
	u.mu.Lock()
	u.editorText = text
	u.mu.Unlock()
	u.emit("ui_editor_text", map[string]string{"mode": "set", "text": text})
}

// PasteToEditor appends text to the composer input on connected clients.
func (u *WebUIContext) PasteToEditor(text string) {
	u.mu.Lock()
	u.editorText += text
	u.mu.Unlock()
	u.emit("ui_editor_text", map[string]string{"mode": "paste", "text": text})
}

// GetEditorText returns the last synced composer draft text.
func (u *WebUIContext) GetEditorText() string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.editorText
}

// SyncEditorText updates the cached composer text from client input events.
func (u *WebUIContext) SyncEditorText(text string) {
	u.mu.Lock()
	u.editorText = text
	u.mu.Unlock()
}

// Custom rejects TUI-only interactive components cleanly in v1 (no ANSI fallback).
func (u *WebUIContext) Custom(context.Context, extension.CustomFactory, *extension.CustomOptions) (any, error) {
	u.notifyTUIOnlyOnce()
	return nil, extension.ErrUIUnavailable
}

// RunRemoteOverlay rejects raw-ANSI subprocess overlays cleanly in v1.
func (u *WebUIContext) RunRemoteOverlay(extension.RemoteOverlayOptions, extension.RemoteOverlayHost, func(extension.RemoteOverlayHandle)) (any, bool) {
	u.notifyTUIOnlyOnce()
	return nil, false
}

func (u *WebUIContext) notifyTUIOnlyOnce() {
	u.mu.Lock()
	already := u.tuiNoticeIssued
	u.tuiNoticeIssued = true
	u.mu.Unlock()
	if !already {
		u.Notify("This extension requires a terminal UI — please run it in the upi CLI.", "info")
	}
}

// AskQuestions implements extension.AskQuestionsUIContext for structured multi-option / write-in questions.
func (u *WebUIContext) AskQuestions(ctx context.Context, req extension.AskQuestionsRequest) (extension.AskQuestionsResponse, error) {
	title := req.Title
	if title == "" && len(req.Questions) > 0 {
		title = req.Questions[0].Question
	}
	resp, err := u.ask(ctx, UIRequest{
		Kind:      "ask_questions",
		Title:     title,
		Questions: req.Questions,
		TimeoutMs: req.TimeoutMs,
	})
	if err != nil {
		return extension.AskQuestionsResponse{Cancelled: true}, err
	}
	return extension.AskQuestionsResponse{
		Cancelled: resp.Cancelled,
		Answers:   resp.Answers,
	}, nil
}

// Compile-time check for optional extension UI interfaces.
var (
	_ extension.UIContext             = (*WebUIContext)(nil)
	_ extension.AskQuestionsUIContext = (*WebUIContext)(nil)
	_ extension.StatusClearer         = (*WebUIContext)(nil)
	_ extension.WorkingMessageClearer = (*WebUIContext)(nil)
	_ extension.PlaceholderOmitter    = (*WebUIContext)(nil)
	_ extension.PrefillOmitter        = (*WebUIContext)(nil)
)
