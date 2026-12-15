package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/MichaelKinsy/PiG/ai"
)

type fakeOAuthProvider struct {
	id   string
	name string
}

func (f fakeOAuthProvider) ID() string               { return f.id }
func (f fakeOAuthProvider) Name() string             { return f.name }
func (f fakeOAuthProvider) UsesCallbackServer() bool { return false }
func (f fakeOAuthProvider) Login(cb ai.OAuthLoginCallbacks) (ai.OAuthCredentials, error) {
	return f.LoginContext(context.Background(), cb)
}
func (f fakeOAuthProvider) LoginContext(ctx context.Context, cb ai.OAuthLoginCallbacks) (ai.OAuthCredentials, error) {
	choice, err := cb.OnSelectContext(ctx, ai.OAuthSelectPrompt{
		Message: "Select login method",
		Options: []ai.OAuthSelectOption{
			{ID: "browser", Label: "Browser login"},
			{ID: "device_code", Label: "Device code"},
		},
	})
	if err != nil {
		return ai.OAuthCredentials{}, err
	}
	if choice == "device_code" && cb.OnDeviceCode != nil {
		cb.OnDeviceCode(ai.OAuthDeviceCodeInfo{
			UserCode:        "ABCD-1234",
			VerificationURI: "https://example.test/device",
		})
	}
	return ai.OAuthCredentials{
		Access:  "fake-access-token",
		Refresh: "fake-refresh-token",
		Expires: time.Now().Add(time.Hour).UnixMilli(),
	}, nil
}
func (f fakeOAuthProvider) RefreshToken(creds ai.OAuthCredentials) (ai.OAuthCredentials, error) {
	return creds, nil
}
func (f fakeOAuthProvider) GetAPIKey(creds ai.OAuthCredentials) string { return creds.Access }

func TestOAuthProvidersListedAndInteractiveFlowPersistsAuth(t *testing.T) {
	agentDir := t.TempDir()
	srv, err := NewServer(Options{
		AgentDir:  agentDir,
		StatePath: filepath.Join(t.TempDir(), "state.json"),
		Token:     "tok",
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	t.Cleanup(srv.Close)

	// 1. GET /api/auth/providers lists built-in OAuth providers (including openai & openai-codex).
	ts := httptest.NewServer(srv)
	t.Cleanup(ts.Close)

	resp := doReq(t, http.MethodGet, ts.URL+"/api/auth/providers", "tok", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/auth/providers = %d", resp.StatusCode)
	}
	var listPayload struct {
		Providers []ProviderAuthStatus `json:"providers"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&listPayload); err != nil {
		t.Fatalf("decode providers: %v", err)
	}
	byID := map[string]ProviderAuthStatus{}
	for _, p := range listPayload.Providers {
		byID[p.Provider] = p
	}
	for _, want := range []string{"openai", "openai-codex", "anthropic", "github-copilot"} {
		p, ok := byID[want]
		if !ok || !p.OAuthSupported {
			t.Fatalf("expected %s with oauthSupported=true in providers, got %+v (present=%v)", want, p, ok)
		}
	}

	// 2. Interactive OAuth flow via start -> poll waiting_input -> respond -> succeeded -> stored in auth.json.
	srv.oauthFlows.providerFn = func(id string) (ai.OAuthProviderInterface, bool) {
		if id == "fake-oauth" {
			return fakeOAuthProvider{id: "fake-oauth", name: "Fake OAuth"}, true
		}
		return nil, false
	}

	startResp := doReq(t, http.MethodPost, ts.URL+"/api/auth/oauth/start", "tok", map[string]string{"provider": "fake-oauth"})
	if startResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/auth/oauth/start = %d", startResp.StatusCode)
	}
	var snap OAuthFlowSnapshot
	if err := json.NewDecoder(startResp.Body).Decode(&snap); err != nil {
		t.Fatalf("decode start snap: %v", err)
	}

	// Wait until flow reaches waiting_input (select).
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		getResp := doReq(t, http.MethodGet, ts.URL+"/api/auth/oauth/"+snap.ID, "tok", nil)
		if err := json.NewDecoder(getResp.Body).Decode(&snap); err != nil {
			t.Fatalf("decode poll snap: %v", err)
		}
		if snap.Status == "waiting_input" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if snap.Status != "waiting_input" || snap.PendingKind != "select" || len(snap.Options) != 2 {
		t.Fatalf("expected waiting_input/select with 2 options, got %+v", snap)
	}

	// Submit selection.
	respondResp := doReq(t, http.MethodPost, ts.URL+"/api/auth/oauth/"+snap.ID+"/respond", "tok", map[string]string{"value": "device_code"})
	if respondResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/auth/oauth/respond = %d", respondResp.StatusCode)
	}

	// Poll until succeeded.
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		getResp := doReq(t, http.MethodGet, ts.URL+"/api/auth/oauth/"+snap.ID, "tok", nil)
		if err := json.NewDecoder(getResp.Body).Decode(&snap); err != nil {
			t.Fatalf("decode final snap: %v", err)
		}
		if snap.Status == "succeeded" || snap.Status == "failed" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if snap.Status != "succeeded" {
		t.Fatalf("expected succeeded, got %+v", snap)
	}
	if snap.DeviceCode != "ABCD-1234" {
		t.Fatalf("expected DeviceCode ABCD-1234, got %q", snap.DeviceCode)
	}

	// Verify credentials were persisted in auth.json.
	store, err := ai.NewAuthStorage(filepath.Join(agentDir, "auth.json"))
	if err != nil {
		t.Fatalf("NewAuthStorage: %v", err)
	}
	cred, ok, err := store.Get("fake-oauth")
	if err != nil || !ok || cred.Type != ai.CredentialOAuth || cred.Access != "fake-access-token" {
		t.Fatalf("expected persisted OAuth credential, got ok=%v err=%v cred=%+v", ok, err, cred)
	}
}
