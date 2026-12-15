package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/MichaelKinsy/PiG/ai"
	"github.com/google/uuid"
)

// OAuthSelectOptionDTO is a selectable login option surfaced to the Desktop UI.
type OAuthSelectOptionDTO struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

// OAuthFlowSnapshot describes the live state of an interactive OAuth login flow.
type OAuthFlowSnapshot struct {
	ID                 string                 `json:"id"`
	Provider           string                 `json:"provider"`
	ProviderName       string                 `json:"providerName"`
	Status             string                 `json:"status"` // "running" | "waiting_input" | "succeeded" | "failed" | "cancelled"
	Progress           string                 `json:"progress,omitempty"`
	Error              string                 `json:"error,omitempty"`
	AuthURL            string                 `json:"authUrl,omitempty"`
	Instructions       string                 `json:"instructions,omitempty"`
	DeviceCode         string                 `json:"deviceCode,omitempty"`
	VerificationURI    string                 `json:"verificationUri,omitempty"`
	PendingKind        string                 `json:"pendingKind,omitempty"` // "select" | "prompt" | "manual_code"
	PendingMessage     string                 `json:"pendingMessage,omitempty"`
	PendingPlaceholder string                 `json:"pendingPlaceholder,omitempty"`
	AllowEmpty         bool                   `json:"allowEmpty,omitempty"`
	Options            []OAuthSelectOptionDTO `json:"options,omitempty"`
}

type oauthPendingInput struct {
	kind   string
	respCh chan string
}

type oauthFlow struct {
	mu      sync.Mutex
	snap    OAuthFlowSnapshot
	cancel  context.CancelFunc
	pending *oauthPendingInput
	endedAt time.Time
}

type oauthFlowManager struct {
	mu           sync.Mutex
	flows        map[string]*oauthFlow
	providerFn   func(id string) (ai.OAuthProviderInterface, bool)
	authPathFunc func() string
}

func newOAuthFlowManager(authPathFunc func() string) *oauthFlowManager {
	return &oauthFlowManager{
		flows:        make(map[string]*oauthFlow),
		providerFn:   ai.GetOAuthProvider,
		authPathFunc: authPathFunc,
	}
}

func (m *oauthFlowManager) Close() {
	m.mu.Lock()
	flows := make([]*oauthFlow, 0, len(m.flows))
	for _, f := range m.flows {
		flows = append(flows, f)
	}
	m.flows = make(map[string]*oauthFlow)
	m.mu.Unlock()
	for _, f := range flows {
		f.cancel()
	}
}

func (m *oauthFlowManager) pruneLocked() {
	cutoff := time.Now().Add(-10 * time.Minute)
	for id, f := range m.flows {
		f.mu.Lock()
		ended := !f.endedAt.IsZero() && f.endedAt.Before(cutoff)
		f.mu.Unlock()
		if ended {
			delete(m.flows, id)
		}
	}
}

func (m *oauthFlowManager) Start(providerID string) (OAuthFlowSnapshot, error) {
	providerID = strings.TrimSpace(providerID)
	lookup := m.providerFn
	if lookup == nil {
		lookup = ai.GetOAuthProvider
	}
	provider, ok := lookup(providerID)
	if !ok || provider == nil {
		return OAuthFlowSnapshot{}, fmt.Errorf("provider %q does not support OAuth login", providerID)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	flowID := uuid.NewString()
	f := &oauthFlow{
		snap: OAuthFlowSnapshot{
			ID:           flowID,
			Provider:     provider.ID(),
			ProviderName: provider.Name(),
			Status:       "running",
			Progress:     "Starting sign-in…",
		},
		cancel: cancel,
	}

	m.mu.Lock()
	m.pruneLocked()
	// Cancel any previous in-flight flow for the same provider.
	for _, prev := range m.flows {
		prev.mu.Lock()
		sameActive := prev.snap.Provider == provider.ID() && prev.endedAt.IsZero()
		prev.mu.Unlock()
		if sameActive {
			prev.cancel()
		}
	}
	m.flows[flowID] = f
	m.mu.Unlock()

	go m.runFlow(ctx, f, provider)
	return f.snapshot(), nil
}

func (f *oauthFlow) snapshot() OAuthFlowSnapshot {
	f.mu.Lock()
	defer f.mu.Unlock()
	cp := f.snap
	if len(f.snap.Options) > 0 {
		cp.Options = append([]OAuthSelectOptionDTO(nil), f.snap.Options...)
	}
	return cp
}

func (f *oauthFlow) awaitInput(ctx context.Context, kind, message, placeholder string, allowEmpty bool, options []OAuthSelectOptionDTO) (string, error) {
	ch := make(chan string, 1)
	f.mu.Lock()
	f.pending = &oauthPendingInput{kind: kind, respCh: ch}
	f.snap.Status = "waiting_input"
	f.snap.PendingKind = kind
	f.snap.PendingMessage = message
	f.snap.PendingPlaceholder = placeholder
	f.snap.AllowEmpty = allowEmpty
	f.snap.Options = options
	f.mu.Unlock()

	defer func() {
		f.mu.Lock()
		if f.pending != nil && f.pending.respCh == ch {
			f.pending = nil
		}
		if f.snap.Status == "waiting_input" {
			f.snap.Status = "running"
		}
		f.snap.PendingKind = ""
		f.snap.PendingMessage = ""
		f.snap.PendingPlaceholder = ""
		f.snap.AllowEmpty = false
		f.snap.Options = nil
		f.mu.Unlock()
	}()

	select {
	case val := <-ch:
		return val, nil
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

func (m *oauthFlowManager) runFlow(ctx context.Context, f *oauthFlow, provider ai.OAuthProviderInterface) {
	defer f.cancel()

	cb := ai.OAuthLoginCallbacks{
		OnAuth: func(info ai.OAuthAuthInfo) {
			f.mu.Lock()
			f.snap.AuthURL = strings.TrimSpace(info.URL)
			f.snap.Instructions = strings.TrimSpace(info.Instructions)
			if f.snap.Progress == "" || f.snap.Progress == "Starting sign-in…" {
				f.snap.Progress = "Open the sign-in link in your browser to continue."
			}
			f.mu.Unlock()
		},
		OnDeviceCode: func(info ai.OAuthDeviceCodeInfo) {
			f.mu.Lock()
			f.snap.DeviceCode = strings.TrimSpace(info.UserCode)
			f.snap.VerificationURI = strings.TrimSpace(info.VerificationURI)
			if f.snap.AuthURL == "" {
				f.snap.AuthURL = f.snap.VerificationURI
			}
			f.snap.Progress = "Enter the device code in your browser and confirm sign-in."
			f.mu.Unlock()
		},
		OnProgress: func(msg string) {
			f.mu.Lock()
			f.snap.Progress = strings.TrimSpace(msg)
			f.mu.Unlock()
		},
		OnSelectContext: func(callCtx context.Context, prompt ai.OAuthSelectPrompt) (string, error) {
			opts := make([]OAuthSelectOptionDTO, 0, len(prompt.Options))
			for _, o := range prompt.Options {
				opts = append(opts, OAuthSelectOptionDTO{ID: o.ID, Label: o.Label})
			}
			return f.awaitInput(callCtx, "select", prompt.Message, "", false, opts)
		},
		OnSelect: func(prompt ai.OAuthSelectPrompt) (string, error) {
			opts := make([]OAuthSelectOptionDTO, 0, len(prompt.Options))
			for _, o := range prompt.Options {
				opts = append(opts, OAuthSelectOptionDTO{ID: o.ID, Label: o.Label})
			}
			return f.awaitInput(ctx, "select", prompt.Message, "", false, opts)
		},
		OnPromptContext: func(callCtx context.Context, prompt ai.OAuthPrompt) (string, error) {
			return f.awaitInput(callCtx, "prompt", prompt.Message, prompt.Placeholder, prompt.AllowEmpty, nil)
		},
		OnPrompt: func(prompt ai.OAuthPrompt) (string, error) {
			return f.awaitInput(ctx, "prompt", prompt.Message, prompt.Placeholder, prompt.AllowEmpty, nil)
		},
		OnManualCodePromptContext: func(callCtx context.Context, prompt ai.AuthManualCodePrompt) (string, error) {
			msg := strings.TrimSpace(prompt.Message)
			if msg == "" {
				msg = "Paste the redirect URL or authorization code"
			}
			return f.awaitInput(callCtx, "manual_code", msg, prompt.Placeholder, false, nil)
		},
		OnManualCodeInputContext: func(callCtx context.Context) (string, error) {
			return f.awaitInput(callCtx, "manual_code", "Paste the redirect URL or authorization code (if localhost callback cannot reach this host)", "http://localhost:... or code", false, nil)
		},
		OnManualCodeInput: func() (string, error) {
			return f.awaitInput(ctx, "manual_code", "Paste the redirect URL or authorization code", "http://localhost:... or code", false, nil)
		},
	}

	type contextualOAuthProvider interface {
		LoginContext(ctx context.Context, callbacks ai.OAuthLoginCallbacks) (ai.OAuthCredentials, error)
	}
	var (
		creds ai.OAuthCredentials
		err   error
	)
	if contextual, ok := provider.(contextualOAuthProvider); ok {
		creds, err = contextual.LoginContext(ctx, cb)
	} else {
		creds, err = provider.Login(cb)
	}
	if err != nil {
		f.mu.Lock()
		if errors.Is(err, context.Canceled) || ctx.Err() == context.Canceled {
			f.snap.Status = "cancelled"
			f.snap.Error = "Login cancelled"
		} else {
			f.snap.Status = "failed"
			f.snap.Error = err.Error()
		}
		f.endedAt = time.Now()
		f.mu.Unlock()
		return
	}

	if store, ok := provider.(ai.OAuthCredentialStore); ok {
		_, err = store.StoreOAuthCredentials(creds)
	} else {
		var credential ai.Credential
		credential, err = ai.CredentialFromOAuth(creds)
		if err == nil {
			authStore, openErr := ai.NewAuthStorage(m.authPathFunc())
			if openErr != nil {
				err = openErr
			} else {
				err = authStore.Set(provider.ID(), credential)
			}
		}
	}
	f.mu.Lock()
	if err != nil {
		f.snap.Status = "failed"
		f.snap.Error = fmt.Sprintf("save credentials: %v", err)
	} else {
		f.snap.Status = "succeeded"
		f.snap.Progress = "Signed in."
		f.snap.Error = ""
	}
	f.endedAt = time.Now()
	f.mu.Unlock()
}

func (m *oauthFlowManager) Get(flowID string) (OAuthFlowSnapshot, bool) {
	m.mu.Lock()
	f, ok := m.flows[flowID]
	m.mu.Unlock()
	if !ok {
		return OAuthFlowSnapshot{}, false
	}
	return f.snapshot(), true
}

func (m *oauthFlowManager) Respond(flowID, value string) (OAuthFlowSnapshot, error) {
	m.mu.Lock()
	f, ok := m.flows[flowID]
	m.mu.Unlock()
	if !ok {
		return OAuthFlowSnapshot{}, errors.New("oauth flow not found")
	}
	f.mu.Lock()
	p := f.pending
	f.mu.Unlock()
	if p == nil {
		return f.snapshot(), errors.New("oauth flow is not waiting for input")
	}
	select {
	case p.respCh <- value:
	default:
	}
	return f.snapshot(), nil
}

func (m *oauthFlowManager) Cancel(flowID string) bool {
	m.mu.Lock()
	f, ok := m.flows[flowID]
	m.mu.Unlock()
	if !ok {
		return false
	}
	f.cancel()
	f.mu.Lock()
	if f.endedAt.IsZero() {
		f.snap.Status = "cancelled"
		f.snap.Error = "Login cancelled"
		f.endedAt = time.Now()
	}
	f.mu.Unlock()
	return true
}

func (s *Server) handleOAuthStart(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Provider string `json:"provider"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Provider) == "" {
		writeError(w, http.StatusBadRequest, "provider is required")
		return
	}
	snap, err := s.oauthFlows.Start(req.Provider)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleOAuthGet(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	snap, ok := s.oauthFlows.Get(id)
	if !ok {
		writeError(w, http.StatusNotFound, "oauth flow not found")
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleOAuthRespond(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var req struct {
		Value string `json:"value"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	snap, err := s.oauthFlows.Respond(id, req.Value)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleOAuthCancel(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	s.oauthFlows.Cancel(id)
	writeJSON(w, http.StatusOK, map[string]any{"cancelled": true})
}

func (s *Server) authFilePath() string {
	return filepath.Join(s.agentDir, "auth.json")
}
