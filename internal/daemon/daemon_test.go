package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/MichaelKinsy/PiG/agent"
	"github.com/MichaelKinsy/PiG/ai"
	"github.com/MichaelKinsy/PiG/coding"
	"github.com/MichaelKinsy/PiG/coding/extension"
	"github.com/gofrs/flock"
	"github.com/gorilla/websocket"
)

func newTestServer(t *testing.T, opts Options) (*Server, *httptest.Server) {
	t.Helper()
	if opts.AgentDir == "" {
		opts.AgentDir = filepath.Join(t.TempDir(), "agent")
	}
	if opts.Token == "" {
		opts.Token = "test-secret-token"
	}
	if opts.WebFS == nil {
		opts.WebFS = fstest.MapFS{
			"index.html": &fstest.MapFile{Data: []byte("<!doctype html><title>upi-test</title>")},
		}
	}
	srv, err := NewServer(opts)
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ts := httptest.NewServer(srv)
	t.Cleanup(func() {
		ts.Close()
		srv.Close()
	})
	return srv, ts
}

func doReq(t *testing.T, method, url, token string, body any) *http.Response {
	t.Helper()
	var r io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		r = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, url, r)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func decodeJSON(t *testing.T, resp *http.Response, dst any) {
	t.Helper()
	defer func() { _ = resp.Body.Close() }()
	if err := json.NewDecoder(resp.Body).Decode(dst); err != nil {
		t.Fatalf("decode JSON: %v", err)
	}
}

func TestAuthAndCORS(t *testing.T) {
	_, ts := newTestServer(t, Options{Token: "tok-123"})

	// Health and static root are accessible without a token.
	resp := doReq(t, http.MethodGet, ts.URL+"/api/health", "", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/health = %d, want 200", resp.StatusCode)
	}
	_ = resp.Body.Close()

	resp = doReq(t, http.MethodGet, ts.URL+"/", "", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET / = %d, want 200", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// Protected API rejects missing or wrong token.
	resp = doReq(t, http.MethodGet, ts.URL+"/api/info", "", nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("GET /api/info without token = %d, want 401", resp.StatusCode)
	}
	_ = resp.Body.Close()

	resp = doReq(t, http.MethodGet, ts.URL+"/api/info", "wrong", nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("GET /api/info wrong token = %d, want 401", resp.StatusCode)
	}
	_ = resp.Body.Close()

	resp = doReq(t, http.MethodGet, ts.URL+"/api/info", "tok-123", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/info valid token = %d, want 200", resp.StatusCode)
	}
	var info map[string]string
	decodeJSON(t, resp, &info)
	if info["microPiVersion"] != coding.MicroPiVersion {
		t.Fatalf("microPiVersion = %q, want %q", info["microPiVersion"], coding.MicroPiVersion)
	}

	// CORS allows loopback origins and denies external origins.
	req, _ := http.NewRequest(http.MethodOptions, ts.URL+"/api/info", nil)
	req.Header.Set("Origin", "http://127.0.0.1:5173")
	corsResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if corsResp.StatusCode != http.StatusNoContent || corsResp.Header.Get("Access-Control-Allow-Origin") != "http://127.0.0.1:5173" {
		t.Fatalf("CORS loopback preflight failed: status=%d allow=%q", corsResp.StatusCode, corsResp.Header.Get("Access-Control-Allow-Origin"))
	}
	_ = corsResp.Body.Close()

	req2, _ := http.NewRequest(http.MethodOptions, ts.URL+"/api/info", nil)
	req2.Header.Set("Origin", "https://evil.example")
	corsResp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	if got := corsResp2.Header.Get("Access-Control-Allow-Origin"); got != "" {
		t.Fatalf("expected empty ACAO for untrusted origin, got %q", got)
	}
	_ = corsResp2.Body.Close()
}

func TestStateStorePersistence(t *testing.T) {
	statePath := filepath.Join(t.TempDir(), "app", "state.json")
	repoDir := t.TempDir()

	st, err := NewStateStore(statePath)
	if err != nil {
		t.Fatal(err)
	}
	ws, err := st.AddWorkspace(repoDir, "demo")
	if err != nil {
		t.Fatal(err)
	}
	// Adding the same directory deduplicates and keeps the same ID.
	ws2, err := st.AddWorkspace(repoDir, "demo-renamed")
	if err != nil {
		t.Fatal(err)
	}
	if ws2.ID != ws.ID || ws2.Name != "demo-renamed" {
		t.Fatalf("expected deduped workspace id=%s, got %+v", ws.ID, ws2)
	}
	if err := st.RecordWorktree(WorktreeLink{WorkspaceID: ws.ID, Branch: "feat/a", Path: filepath.Join(repoDir, ".wt/feat-a")}); err != nil {
		t.Fatal(err)
	}
	hide := true
	if _, err := st.UpdatePrefs(func(p *UIPrefs) {
		p.Theme = "dark"
		p.SidebarHidden = &hide
	}); err != nil {
		t.Fatal(err)
	}

	reloaded, err := NewStateStore(statePath)
	if err != nil {
		t.Fatal(err)
	}
	snap := reloaded.Snapshot()
	if len(snap.Workspaces) != 1 || len(snap.Worktrees) != 1 || snap.Prefs.Theme != "dark" || snap.Prefs.SidebarHidden == nil || !*snap.Prefs.SidebarHidden {
		t.Fatalf("unexpected reloaded state: %+v", snap)
	}
	removed, err := reloaded.RemoveWorkspace(ws.ID)
	if err != nil || !removed {
		t.Fatalf("RemoveWorkspace = (%v, %v)", removed, err)
	}
	if snap := reloaded.Snapshot(); len(snap.Workspaces) != 0 || len(snap.Worktrees) != 0 {
		t.Fatalf("expected workspaces and worktrees cleared, got %+v", snap)
	}
}

func TestSessionLockerAndReadOnlyTakeover(t *testing.T) {
	lockTarget := filepath.Join(t.TempDir(), "s1.jsonl")
	l1 := NewSessionLocker()
	defer l1.Close()
	l2 := NewSessionLocker()
	defer l2.Close()

	ok, err := l1.TryAcquire(lockTarget)
	if err != nil || !ok {
		t.Fatalf("l1.TryAcquire = (%v, %v)", ok, err)
	}
	ok2, err := l2.TryAcquire(lockTarget)
	if err != nil || ok2 {
		t.Fatalf("l2.TryAcquire while l1 holds lock = (%v, %v), want (false, nil)", ok2, err)
	}
	l1.Release(lockTarget)
	ok2, err = l2.TryAcquire(lockTarget)
	if err != nil || !ok2 {
		t.Fatalf("l2.TryAcquire after l1 release = (%v, %v), want (true, nil)", ok2, err)
	}
	l2.Release(lockTarget)

	// End-to-end read-only fallback + takeover through Server HTTP handlers.
	agentDir := filepath.Join(t.TempDir(), "agent")
	cwd := t.TempDir()
	svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{
		CWD:      cwd,
		AgentDir: agentDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	sm, err := coding.SessionManagerFor(svcs, coding.SessionStartOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := sm.AppendSessionInfo("CLI Active Session"); err != nil {
		t.Fatal(err)
	}
	if _, err := sm.AppendMessage(agent.AgentMessage{
		User: &agent.UserMessage{
			Role:      agent.RoleUser,
			Content:   ai.UserText("hello from cli"),
			Timestamp: time.Now().UnixMilli(),
		},
	}); err != nil {
		t.Fatal(err)
	}
	sessionPath := sm.Path()
	sessionID := sm.ID()
	svcs.Close()

	// Simulate an active upi CLI holding the advisory flock.
	extLock := flock.New(LockPath(sessionPath))
	locked, err := extLock.TryLock()
	if err != nil || !locked {
		t.Fatalf("external flock failed: %v %v", locked, err)
	}
	defer func() { _ = extLock.Unlock() }()

	_, ts := newTestServer(t, Options{AgentDir: agentDir, Token: "tok"})

	resp := doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+sessionID, "tok", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET locked session = %d, want 200", resp.StatusCode)
	}
	var detail map[string]any
	decodeJSON(t, resp, &detail)
	if detail["readOnly"] != true || detail["name"] != "CLI Active Session" {
		t.Fatalf("expected read-only session detail, got %+v", detail)
	}

	// Attempting to send a prompt while locked must return 423 Locked.
	promptResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+sessionID+"/prompt", "tok", map[string]string{"prompt": "hi"})
	if promptResp.StatusCode != http.StatusLocked {
		t.Fatalf("POST prompt on read-only session = %d, want 423", promptResp.StatusCode)
	}
	_ = promptResp.Body.Close()

	// Release external CLI lock and upgrade via takeover.
	_ = extLock.Unlock()
	takeoverResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+sessionID+"/takeover", "tok", nil)
	if takeoverResp.StatusCode != http.StatusOK {
		t.Fatalf("POST takeover = %d, want 200", takeoverResp.StatusCode)
	}
	var taken map[string]any
	decodeJSON(t, takeoverResp, &taken)
	if taken["readOnly"] != false {
		t.Fatalf("expected writable session after takeover, got %+v", taken)
	}
}

func TestParseSSHConfig(t *testing.T) {
	dir := t.TempDir()
	confD := filepath.Join(dir, "config.d")
	if err := os.MkdirAll(confD, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(confD, "gpu.conf"), []byte(`
Host gpu-box
  HostName 10.0.0.42
  User cuda
  Port 2222
`), 0o600); err != nil {
		t.Fatal(err)
	}
	mainCfg := filepath.Join(dir, "config")
	if err := os.WriteFile(mainCfg, []byte(`
Include config.d/*.conf

Host *
  ServerAliveInterval 30

Host dev-vm prod-? !excluded
  HostName 192.168.1.10
  User alice
`), 0o600); err != nil {
		t.Fatal(err)
	}

	hosts, err := ParseSSHConfig(mainCfg)
	if err != nil {
		t.Fatal(err)
	}
	if len(hosts) != 2 {
		t.Fatalf("expected 2 concrete hosts, got %+v", hosts)
	}
	if hosts[0].Alias != "gpu-box" || hosts[0].HostName != "10.0.0.42" || hosts[0].User != "cuda" || hosts[0].Port != 2222 {
		t.Fatalf("unexpected host[0]: %+v", hosts[0])
	}
	if hosts[1].Alias != "dev-vm" || hosts[1].HostName != "192.168.1.10" || hosts[1].User != "alice" {
		t.Fatalf("unexpected host[1]: %+v", hosts[1])
	}

	missing, err := ParseSSHConfig(filepath.Join(dir, "nonexistent"))
	if err != nil || len(missing) != 0 {
		t.Fatalf("expected empty slice on missing config, got (%+v, %v)", missing, err)
	}
}

func TestWebUIContextBridge(t *testing.T) {
	var (
		mu       sync.Mutex
		events   []wsEnvelope
		reqReady = make(chan UIRequest, 4)
	)
	ui := NewWebUIContext(func(msgType string, payload any) {
		mu.Lock()
		events = append(events, wsEnvelope{Type: msgType, Payload: payload})
		mu.Unlock()
		if msgType == "ui_request" {
			if req, ok := payload.(UIRequest); ok {
				reqReady <- req
			}
		}
	})

	// Widget & status with ANSI stripping.
	ui.SetWidget("plan", []string{"\x1b[32mStep 1\x1b[0m", "Step 2"}, &extension.ExtensionWidgetOptions{Placement: extension.WidgetPlacementAboveEditor})
	ui.SetStatus("ext", "\x1b[36mready\x1b[0m")
	ui.SetWorkingMessage("\x1b[33mIndexing\x1b[0m")
	ui.SetTitle("Build")
	ui.SetEditorText("draft ")
	ui.PasteToEditor("more")
	if got := ui.GetEditorText(); got != "draft more" {
		t.Fatalf("GetEditorText = %q, want %q", got, "draft more")
	}

	snap := ui.Snapshot()
	if snap.Widgets["plan"].Lines[0] != "Step 1" || snap.Statuses["ext"] != "ready" || *snap.WorkingMessage != "Indexing" || snap.Title != "Build" {
		t.Fatalf("unexpected UISnapshot: %+v", snap)
	}
	ui.SetWidget("plan", nil, nil)
	ui.ClearStatus("ext")
	ui.ClearWorkingMessage()
	snap = ui.Snapshot()
	if len(snap.Widgets) != 0 || len(snap.Statuses) != 0 || snap.WorkingMessage != nil {
		t.Fatalf("expected cleared UI state, got %+v", snap)
	}

	// Blocking Select dialog resolved asynchronously.
	selectDone := make(chan string, 1)
	go func() {
		choice, err := ui.Select(context.Background(), "Pick one", []string{"alpha", "beta"}, extension.ExtensionUIDialogOptions{})
		if err != nil {
			t.Errorf("Select failed: %v", err)
			return
		}
		selectDone <- choice
	}()
	req := <-reqReady
	if req.Kind != "select" || len(req.Options) != 2 {
		t.Fatalf("unexpected UIRequest: %+v", req)
	}
	if !ui.Resolve(UIResponse{ID: req.ID, Value: "beta"}) {
		t.Fatalf("expected Resolve to match pending ID")
	}
	if got := <-selectDone; got != "beta" {
		t.Fatalf("Select returned %q, want beta", got)
	}

	// Dialog timeout cancels cleanly.
	timeoutMs := 25.0
	if _, err := ui.Confirm(context.Background(), "Timeout", "Wait", extension.ExtensionUIDialogOptions{Timeout: &timeoutMs}); !errors.Is(err, context.Canceled) {
		t.Fatalf("Confirm timeout err = %v, want context.Canceled", err)
	}
	<-reqReady

	// TUI-only Custom & RunRemoteOverlay return unavailable and notify only once.
	if _, err := ui.Custom(context.Background(), nil, nil); !errors.Is(err, extension.ErrUIUnavailable) {
		t.Fatalf("Custom err = %v, want ErrUIUnavailable", err)
	}
	if _, ok := ui.RunRemoteOverlay(extension.RemoteOverlayOptions{}, nil, nil); ok {
		t.Fatalf("RunRemoteOverlay expected ok=false")
	}

	mu.Lock()
	notifyCount := 0
	for _, ev := range events {
		if ev.Type == "ui_notify" {
			notifyCount++
		}
	}
	mu.Unlock()
	if notifyCount != 1 {
		t.Fatalf("expected 1 one-time TUI-only notification, got %d", notifyCount)
	}
}

func TestSearchPiCatalog(t *testing.T) {
	mockNPM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.URL.Query().Get("text"), "keywords:pi-package") {
			t.Errorf("missing keywords:pi-package in query: %q", r.URL.RawQuery)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"objects": []map[string]any{
				{
					"downloads": map[string]any{"weekly": 512},
					"package": map[string]any{
						"name":        "@demo/pi-theme-nord",
						"version":     "1.2.0",
						"description": "Nord theme",
						"keywords":    []string{"pi-package", "pi-theme"},
					},
				},
				{
					"downloads": map[string]any{"weekly": 100},
					"package": map[string]any{
						"name":        "@demo/pi-ext-git",
						"version":     "0.5.0",
						"description": "Git tools",
						"keywords":    []string{"pi-package", "pi-extension"},
					},
				},
			},
		})
	}))
	defer mockNPM.Close()

	_, ts := newTestServer(t, Options{NPMRegistry: mockNPM.URL, Token: "tok"})
	resp := doReq(t, http.MethodGet, ts.URL+"/api/packages/search?q=nord&kind=theme", "tok", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/packages/search = %d, want 200", resp.StatusCode)
	}
	var payload struct {
		Packages []PiCatalogHit `json:"packages"`
	}
	decodeJSON(t, resp, &payload)
	if len(payload.Packages) != 1 || payload.Packages[0].Name != "@demo/pi-theme-nord" || *payload.Packages[0].WeeklyDownloads != 512 {
		t.Fatalf("unexpected catalog search result: %+v", payload.Packages)
	}
}

func TestWorkspaceFilesGitDiffWorktreeAndDocsearch(t *testing.T) {
	repo := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("top-secret"), 0o600); err != nil {
		t.Fatal(err)
	}

	mustGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, out)
		}
	}
	mustGit("init")
	if err := os.WriteFile(filepath.Join(repo, "main.go"), []byte("package main\n\n// QuantumFluxToken searchable symbol\nfunc main() {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit("add", "main.go")
	mustGit("commit", "-m", "initial")

	// Add an escaping symlink inside the workspace to test symlink jail rejection.
	if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(repo, "escape.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(repo, "escape-dir")); err != nil {
		t.Fatal(err)
	}

	_, ts := newTestServer(t, Options{Token: "tok"})

	// Register workspace.
	addResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]string{"path": repo})
	if addResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/workspaces = %d", addResp.StatusCode)
	}
	var ws Workspace
	decodeJSON(t, addResp, &ws)

	// Path traversal and symlink escapes must be rejected.
	for _, bad := range []string{"../secret.txt", "escape.txt"} {
		r := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+ws.ID+"/file?path="+bad, "tok", nil)
		if r.StatusCode != http.StatusBadRequest {
			t.Fatalf("GET file %q = %d, want 400", bad, r.StatusCode)
		}
		_ = r.Body.Close()
	}
	putEscape := doReq(t, http.MethodPut, ts.URL+"/api/workspaces/"+ws.ID+"/file", "tok", map[string]string{
		"path":    "escape-dir/pwn.txt",
		"content": "nope",
	})
	if putEscape.StatusCode != http.StatusBadRequest {
		t.Fatalf("PUT file through escaping symlink dir = %d, want 400", putEscape.StatusCode)
	}
	_ = putEscape.Body.Close()

	// Read with Chroma highlight + write update + untracked file -> diff -> commit.
	getResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+ws.ID+"/file?path=main.go&highlight=1", "tok", nil)
	if getResp.StatusCode != http.StatusOK {
		t.Fatalf("GET main.go = %d", getResp.StatusCode)
	}
	var filePayload map[string]any
	decodeJSON(t, getResp, &filePayload)
	if !strings.Contains(filePayload["highlightedHtml"].(string), "<span") {
		t.Fatalf("expected chroma HTML spans, got %q", filePayload["highlightedHtml"])
	}

	putResp := doReq(t, http.MethodPut, ts.URL+"/api/workspaces/"+ws.ID+"/file", "tok", map[string]string{
		"path":    "main.go",
		"content": "package main\n\n// QuantumFluxToken searchable symbol\nfunc main() { println(\"hi\") }\n",
	})
	if putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT main.go = %d", putResp.StatusCode)
	}
	_ = putResp.Body.Close()

	if err := os.WriteFile(filepath.Join(repo, "notes.txt"), []byte("line 1\nline 2\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	diffResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+ws.ID+"/diff", "tok", nil)
	if diffResp.StatusCode != http.StatusOK {
		t.Fatalf("GET diff = %d", diffResp.StatusCode)
	}
	var diffPayload struct {
		Files []DiffFile `json:"files"`
	}
	decodeJSON(t, diffResp, &diffPayload)
	if len(diffPayload.Files) < 2 {
		t.Fatalf("expected modified + untracked files in diff, got %+v", diffPayload.Files)
	}

	commitResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/commit", "tok", map[string]any{
		"message": "update main and add notes",
		"paths":   []string{"main.go", "notes.txt"},
	})
	if commitResp.StatusCode != http.StatusOK {
		t.Fatalf("POST git/commit = %d", commitResp.StatusCode)
	}
	_ = commitResp.Body.Close()

	// Docsearch query finds QuantumFluxToken in main.go.
	searchResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+ws.ID+"/search?q=QuantumFluxToken", "tok", nil)
	if searchResp.StatusCode != http.StatusOK {
		t.Fatalf("GET search = %d", searchResp.StatusCode)
	}
	var searchPayload struct {
		Ready bool                      `json:"ready"`
		Hits  []coding.ProjectSearchHit `json:"hits"`
	}
	decodeJSON(t, searchResp, &searchPayload)
	if !searchPayload.Ready || len(searchPayload.Hits) == 0 || searchPayload.Hits[0].Path != "main.go" {
		t.Fatalf("unexpected docsearch payload: %+v", searchPayload)
	}

	// Create and remove a real Git worktree.
	wtResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]string{
		"branch": "feat/wt-test",
	})
	if wtResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST worktrees = %d", wtResp.StatusCode)
	}
	var wt WorktreeLink
	decodeJSON(t, wtResp, &wt)
	if _, err := os.Stat(wt.Path); err != nil {
		t.Fatalf("worktree dir missing: %v", err)
	}

	// Reject removing an unknown path, then remove the real worktree.
	badDel := doReq(t, http.MethodDelete, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]any{"path": outside})
	if badDel.StatusCode != http.StatusBadRequest {
		t.Fatalf("DELETE unknown worktree = %d, want 400", badDel.StatusCode)
	}
	_ = badDel.Body.Close()

	delWT := doReq(t, http.MethodDelete, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]any{"path": wt.Path, "force": true})
	if delWT.StatusCode != http.StatusOK {
		t.Fatalf("DELETE worktree = %d, want 200", delWT.StatusCode)
	}
	_ = delWT.Body.Close()
}

func TestSettingsPromptsKeybindingsAndAuthSafety(t *testing.T) {
	agentDir := filepath.Join(t.TempDir(), "agent")
	cwd := t.TempDir()
	if err := os.MkdirAll(agentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agentDir, "auth.json"), []byte(`{
  "anthropic": {"type": "api_key", "key": "sk-ant-SUPER-SECRET"},
  "openai": {"type": "oauth", "access": "oauth-SUPER-SECRET"}
}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cwd, "AGENTS.md"), []byte("# Rules\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	_, ts := newTestServer(t, Options{AgentDir: agentDir, Token: "tok"})

	// Deep-merge PATCH settings + partial prefs preservation.
	hide := true
	p1 := doReq(t, http.MethodPatch, ts.URL+"/api/settings", "tok", map[string]any{
		"settings": map[string]any{
			"defaultProvider": "anthropic",
			"compaction":      map[string]any{"enabled": true, "reserveTokens": 16384},
		},
		"prefs": map[string]any{"theme": "dark", "sidebarHidden": hide},
	})
	if p1.StatusCode != http.StatusOK {
		t.Fatalf("PATCH settings #1 = %d", p1.StatusCode)
	}
	_ = p1.Body.Close()

	p2 := doReq(t, http.MethodPatch, ts.URL+"/api/settings", "tok", map[string]any{
		"settings": map[string]any{
			"compaction": map[string]any{"keepRecentTokens": 20000},
		},
		"prefs": map[string]any{"fontSize": 14},
	})
	if p2.StatusCode != http.StatusOK {
		t.Fatalf("PATCH settings #2 = %d", p2.StatusCode)
	}
	var merged struct {
		Settings map[string]any `json:"settings"`
		Prefs    UIPrefs        `json:"prefs"`
	}
	decodeJSON(t, p2, &merged)
	comp := merged.Settings["compaction"].(map[string]any)
	if comp["enabled"] != true || comp["reserveTokens"].(float64) != 16384 || comp["keepRecentTokens"].(float64) != 20000 {
		t.Fatalf("deep merge failed: %+v", comp)
	}
	if merged.Prefs.Theme != "dark" || merged.Prefs.FontSize != 14 || merged.Prefs.SidebarHidden == nil || !*merged.Prefs.SidebarHidden {
		t.Fatalf("partial prefs patch clobbered existing fields: %+v", merged.Prefs)
	}

	// Auth providers endpoint must never leak secret values.
	authResp := doReq(t, http.MethodGet, ts.URL+"/api/auth/providers", "tok", nil)
	if authResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/auth/providers = %d", authResp.StatusCode)
	}
	authRaw, _ := io.ReadAll(authResp.Body)
	_ = authResp.Body.Close()
	if strings.Contains(string(authRaw), "SUPER-SECRET") {
		t.Fatalf("auth provider status leaked secret material: %s", authRaw)
	}
	if !strings.Contains(string(authRaw), `"anthropic"`) || !strings.Contains(string(authRaw), `"openai"`) {
		t.Fatalf("expected anthropic and openai in auth status: %s", authRaw)
	}

	// Prompts read/write/delete + AGENTS.md discovery.
	putP := doReq(t, http.MethodPut, ts.URL+"/api/prompts?scope=project&cwd="+cwd, "tok", map[string]string{
		"system": "Be concise.",
		"append": "Always run tests.",
	})
	if putP.StatusCode != http.StatusOK {
		t.Fatalf("PUT prompts = %d", putP.StatusCode)
	}
	_ = putP.Body.Close()

	getP := doReq(t, http.MethodGet, ts.URL+"/api/prompts?scope=project&cwd="+cwd, "tok", nil)
	var prompts struct {
		System       string   `json:"system"`
		Append       string   `json:"append"`
		ContextFiles []string `json:"contextFiles"`
	}
	decodeJSON(t, getP, &prompts)
	if prompts.System != "Be concise." || prompts.Append != "Always run tests." || len(prompts.ContextFiles) != 1 {
		t.Fatalf("unexpected prompts response: %+v", prompts)
	}

	// Models catalog returns builtin models without leaking credentials.
	modelsResp := doReq(t, http.MethodGet, ts.URL+"/api/models", "tok", nil)
	if modelsResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/models = %d", modelsResp.StatusCode)
	}
	var modelsPayload struct {
		Models []map[string]any `json:"models"`
	}
	decodeJSON(t, modelsResp, &modelsPayload)
	if len(modelsPayload.Models) == 0 {
		t.Fatalf("expected non-empty models catalog from microPi")
	}

	// Keybindings round-trip.
	putK := doReq(t, http.MethodPut, ts.URL+"/api/keybindings", "tok", map[string]any{"abort": "escape"})
	if putK.StatusCode != http.StatusOK {
		t.Fatalf("PUT keybindings = %d", putK.StatusCode)
	}
	_ = putK.Body.Close()
	getK := doReq(t, http.MethodGet, ts.URL+"/api/keybindings", "tok", nil)
	var kb struct {
		Keybindings map[string]any `json:"keybindings"`
	}
	decodeJSON(t, getK, &kb)
	if kb.Keybindings["abort"] != "escape" {
		t.Fatalf("unexpected keybindings: %+v", kb.Keybindings)
	}
}

func TestLinuxPTYWebSocket(t *testing.T) {
	_, ts := newTestServer(t, Options{Token: "tok"})
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws/pty?token=tok&cols=80&rows=24&cwd=" + t.TempDir()
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial /ws/pty: %v", err)
	}
	defer func() { _ = conn.Close() }()

	// Send resize control frame, then echo a unique marker.
	if err := conn.WriteJSON(map[string]any{"type": "resize", "cols": 100, "rows": 30}); err != nil {
		t.Fatalf("write resize: %v", err)
	}
	if err := conn.WriteMessage(websocket.BinaryMessage, []byte("echo PTY_MARKER_9911\n")); err != nil {
		t.Fatalf("write stdin: %v", err)
	}

	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var out strings.Builder
	for !strings.Contains(out.String(), "PTY_MARKER_9911") {
		_, chunk, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("read pty output before marker (got %q): %v", out.String(), err)
		}
		out.Write(chunk)
	}
}

// TestNonGitAndUnbornGitWorkspaces guards that plain folders without .git and freshly initialized
// git repos without commits never leak git stderr into the branch or diff fields.
func TestNonGitAndUnbornGitWorkspaces(t *testing.T) {
	plainDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(plainDir, "note.md"), []byte("# PlainFolderToken\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	_, ts := newTestServer(t, Options{Token: "tok"})

	addResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]string{"path": plainDir})
	if addResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/workspaces = %d", addResp.StatusCode)
	}
	var ws Workspace
	decodeJSON(t, addResp, &ws)

	diffResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+ws.ID+"/diff", "tok", nil)
	if diffResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /diff on plain dir = %d", diffResp.StatusCode)
	}
	var diffPayload struct {
		IsGit  bool       `json:"isGit"`
		Branch string     `json:"branch"`
		Files  []DiffFile `json:"files"`
	}
	decodeJSON(t, diffResp, &diffPayload)
	if diffPayload.IsGit || diffPayload.Branch != "" || len(diffPayload.Files) != 0 {
		t.Fatalf("unexpected non-git diff response: %+v", diffPayload)
	}

	// File tree and docsearch still work normally without Git.
	treeResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+ws.ID+"/tree", "tok", nil)
	if treeResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /tree on plain dir = %d", treeResp.StatusCode)
	}
	var treePayload struct {
		Entries []FileNode `json:"entries"`
	}
	decodeJSON(t, treeResp, &treePayload)
	if len(treePayload.Entries) != 1 || treePayload.Entries[0].Name != "note.md" {
		t.Fatalf("unexpected tree entries on plain dir: %+v", treePayload.Entries)
	}

	// Fresh git init with zero commits must report isGit=true and a clean branch name (no fatal: HEAD stderr).
	unbornDir := t.TempDir()
	initCmd := exec.Command("git", "init", "-b", "main")
	initCmd.Dir = unbornDir
	if out, err := initCmd.CombinedOutput(); err != nil {
		t.Fatalf("git init failed: %v\n%s", err, out)
	}
	if err := os.WriteFile(filepath.Join(unbornDir, "hello.txt"), []byte("hi\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	addUnborn := doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]string{"path": unbornDir})
	var wsUnborn Workspace
	decodeJSON(t, addUnborn, &wsUnborn)

	unbornDiff := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+wsUnborn.ID+"/diff", "tok", nil)
	var unbornPayload struct {
		IsGit  bool       `json:"isGit"`
		Branch string     `json:"branch"`
		Files  []DiffFile `json:"files"`
	}
	decodeJSON(t, unbornDiff, &unbornPayload)
	if !unbornPayload.IsGit || unbornPayload.Branch != "main" || len(unbornPayload.Files) != 1 {
		t.Fatalf("unexpected unborn git diff response: %+v", unbornPayload)
	}
}

// TestSessionListCacheAndWSSkipSnapshot guards that SessionHub caches unchanged directory scans,
// automatically invalidates via directory stat fingerprint when external session files appear,
// indexes ID->path, and honors ?snapshot=0 on WS subscribe.
func TestSessionListCacheAndWSSkipSnapshot(t *testing.T) {
	agentDir := filepath.Join(t.TempDir(), "agent")
	cwd := t.TempDir()
	srv, ts := newTestServer(t, Options{AgentDir: agentDir, Token: "tok"})

	// Empty list primes the fingerprint cache cleanly.
	list1, err := srv.hub.List("")
	if err != nil {
		t.Fatalf("initial List: %v", err)
	}
	if len(list1) != 0 {
		t.Fatalf("expected 0 sessions initially, got %d", len(list1))
	}

	// Simulate a persisted session written on disk (flushed once a message is appended).
	svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{
		CWD:      cwd,
		AgentDir: agentDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	sm, err := coding.SessionManagerFor(svcs, coding.SessionStartOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := sm.AppendSessionInfo("Cached Session"); err != nil {
		t.Fatal(err)
	}
	if _, err := sm.AppendMessage(agent.AgentMessage{
		User: &agent.UserMessage{
			Role:      agent.RoleUser,
			Content:   ai.UserText("hello cache"),
			Timestamp: time.Now().UnixMilli(),
		},
	}); err != nil {
		t.Fatal(err)
	}
	sessionID := sm.ID()
	svcs.Close()

	// Directory fingerprint changes automatically, invalidating the empty cache and populating idToPath.
	list2, err := srv.hub.List("")
	if err != nil {
		t.Fatalf("second List: %v", err)
	}
	if len(list2) != 1 || list2[0].ID != sessionID {
		t.Fatalf("expected persisted session after fingerprint change, got %+v", list2)
	}
	// Calling List again hits the fingerprint cache and returns the same entry.
	list3, err := srv.hub.List("")
	if err != nil {
		t.Fatalf("third List (cached): %v", err)
	}
	if len(list3) != 1 || list3[0].ID != sessionID {
		t.Fatalf("unexpected cached list: %+v", list3)
	}

	// Opening by UUID resolves via idToPath index and returns full detail.
	getResp := doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+sessionID, "tok", nil)
	if getResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/sessions/%s = %d", sessionID, getResp.StatusCode)
	}
	_ = getResp.Body.Close()

	// Connect with ?snapshot=0 and verify live events arrive without an initial snapshot frame.
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws/sessions/" + sessionID + "?token=tok&snapshot=0"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws with snapshot=0: %v", err)
	}
	defer func() { _ = conn.Close() }()

	ms, ok := srv.hub.Get(sessionID)
	if !ok {
		t.Fatalf("session %s not in hub", sessionID)
	}
	ms.ui.Notify("live-check", "info")

	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	for {
		var env wsEnvelope
		if err := conn.ReadJSON(&env); err != nil {
			t.Fatalf("read ws frame: %v", err)
		}
		if env.Type == "snapshot" {
			t.Fatalf("unexpected duplicate snapshot frame when ?snapshot=0 was set")
		}
		if env.Type == "ui_notify" {
			break
		}
	}
}

// TestSSHTunnelHelpersAndNotify guards SSH alias validation, remote discovery parsing,
// /api/ssh/connect validation, /api/ssh/disconnect, and /api/notify.
func TestSSHTunnelHelpersAndNotify(t *testing.T) {
	for _, valid := range []string{"gpu-box", "dev_01.internal", "prod-eu-1"} {
		if err := ValidateSSHAlias(valid); err != nil {
			t.Fatalf("ValidateSSHAlias(%q) unexpected err: %v", valid, err)
		}
	}
	for _, invalid := range []string{"", "   ", "-oProxyCommand=id", "host;whoami", "a b", "host/path"} {
		if err := ValidateSSHAlias(invalid); err == nil {
			t.Fatalf("ValidateSSHAlias(%q) expected error, got nil", invalid)
		}
	}

	script := RemoteBootstrapScript()
	if !strings.Contains(script, "remote-daemon.json") || !strings.Contains(script, "--state-file") {
		t.Fatalf("unexpected RemoteBootstrapScript: %s", script)
	}

	disc, err := parseRemoteDiscoveryOutput("Welcome banner\n{\"addr\":\"127.0.0.1:43210\",\"token\":\"secret-tok\"}\n")
	if err != nil || disc.Addr != "127.0.0.1:43210" || disc.Token != "secret-tok" {
		t.Fatalf("parseRemoteDiscoveryOutput valid = (%+v, %v)", disc, err)
	}
	if _, err := parseRemoteDiscoveryOutput("no json here"); err == nil {
		t.Fatalf("expected error on missing JSON")
	}
	if _, err := parseRemoteDiscoveryOutput(`{"addr":"127.0.0.1:1"}`); err == nil {
		t.Fatalf("expected error on missing token")
	}

	_, ts := newTestServer(t, Options{Token: "tok"})

	badSSH := doReq(t, http.MethodPost, ts.URL+"/api/ssh/connect", "tok", map[string]string{"alias": "-oBadFlag=1"})
	if badSSH.StatusCode != http.StatusBadRequest {
		t.Fatalf("POST /api/ssh/connect invalid alias = %d, want 400", badSSH.StatusCode)
	}
	_ = badSSH.Body.Close()

	discResp := doReq(t, http.MethodPost, ts.URL+"/api/ssh/disconnect", "tok", nil)
	if discResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/ssh/disconnect = %d, want 200", discResp.StatusCode)
	}
	_ = discResp.Body.Close()

	notifyResp := doReq(t, http.MethodPost, ts.URL+"/api/notify", "tok", map[string]string{
		"title": "microPi",
		"body":  "Test notification",
	})
	if notifyResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/notify = %d, want 200", notifyResp.StatusCode)
	}
	_ = notifyResp.Body.Close()
}

// TestInstantSessionOpenAndBackgroundHydration guards that GET /api/sessions/{id} returns
// persisted JSONL messages immediately while AgentSessionServices hydrates asynchronously,
// emits session_meta over WS (?snapshot=0&meta=1), and gates mutations via waitHydrated.
func TestInstantSessionOpenAndBackgroundHydration(t *testing.T) {
	agentDir := filepath.Join(t.TempDir(), "agent")
	cwd := t.TempDir()

	svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{
		CWD:      cwd,
		AgentDir: agentDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	sm, err := coding.SessionManagerFor(svcs, coding.SessionStartOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := sm.AppendSessionInfo("Instant Preview"); err != nil {
		t.Fatal(err)
	}
	if _, err := sm.AppendMessage(agent.AgentMessage{
		User: &agent.UserMessage{
			Role:      agent.RoleUser,
			Content:   ai.UserText("hello instant open"),
			Timestamp: time.Now().UnixMilli(),
		},
	}); err != nil {
		t.Fatal(err)
	}
	sessionID := sm.ID()
	svcs.Close()

	_, ts := newTestServer(t, Options{AgentDir: agentDir, Token: "tok"})

	// Immediate open returns JSONL preview content right away.
	resp := doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+sessionID, "tok", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/sessions/%s = %d", sessionID, resp.StatusCode)
	}
	var detail struct {
		ID       string `json:"id"`
		Name     string `json:"name"`
		ReadOnly bool   `json:"readOnly"`
		Messages []any  `json:"messages"`
	}
	decodeJSON(t, resp, &detail)
	if detail.ID != sessionID || detail.Name != "Instant Preview" || detail.ReadOnly || len(detail.Messages) != 1 {
		t.Fatalf("unexpected instant session detail: %+v", detail)
	}

	// Subscribing with ?snapshot=0&meta=1 delivers session_meta once hydration completes.
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws/sessions/" + sessionID + "?token=tok&snapshot=0&meta=1"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer func() { _ = conn.Close() }()

	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var env wsEnvelope
	if err := conn.ReadJSON(&env); err != nil {
		t.Fatalf("read session_meta frame: %v", err)
	}
	if env.Type != "session_meta" {
		t.Fatalf("expected session_meta frame, got %q", env.Type)
	}

	// Write operation waits for hydration cleanly and persists the new session name.
	renameResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+sessionID+"/rename", "tok", map[string]string{
		"name": "Hydrated Session",
	})
	if renameResp.StatusCode != http.StatusOK {
		t.Fatalf("POST rename = %d, want 200", renameResp.StatusCode)
	}
	var renamed map[string]string
	decodeJSON(t, renameResp, &renamed)
	if renamed["name"] != "Hydrated Session" {
		t.Fatalf("renamed = %+v, want Hydrated Session", renamed)
	}

	afterResp := doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+sessionID, "tok", nil)
	var after struct {
		Name      string `json:"name"`
		Hydrating bool   `json:"hydrating"`
	}
	decodeJSON(t, afterResp, &after)
	if after.Name != "Hydrated Session" || after.Hydrating {
		t.Fatalf("unexpected post-hydration detail: %+v", after)
	}
}

func TestBuiltInCommandsWorkflowsAndAskQuestions(t *testing.T) {
	cwd := t.TempDir()
	_, ts := newTestServer(t, Options{Token: "tok"})

	// Create session and verify built-in workflow commands are registered and returned by GET /commands.
	createResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{"cwd": cwd})
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/sessions = %d", createResp.StatusCode)
	}
	var created struct {
		ID       string                  `json:"id"`
		Workflow coding.WorkflowSnapshot `json:"workflow"`
	}
	decodeJSON(t, createResp, &created)
	if created.ID == "" {
		t.Fatal("empty session ID")
	}

	cmdResp := doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+created.ID+"/commands", "tok", nil)
	if cmdResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /commands = %d", cmdResp.StatusCode)
	}
	var cmds struct {
		Commands []extension.SlashCommandInfo `json:"commands"`
	}
	decodeJSON(t, cmdResp, &cmds)
	found := map[string]bool{}
	for _, c := range cmds.Commands {
		found[c.Name] = true
	}
	for _, want := range []string{"grill-me", "plan", "goal", "deep", "teamwork"} {
		if !found[want] {
			t.Fatalf("missing built-in command /%s in %+v", want, cmds.Commands)
		}
	}

	// Toggle Deep Reasoning via POST /workflow/action and verify GET /workflow reflects it.
	actResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+created.ID+"/workflow/action", "tok", map[string]any{
		"action": "deep_toggle",
	})
	if actResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /workflow/action = %d", actResp.StatusCode)
	}
	var wf coding.WorkflowSnapshot
	decodeJSON(t, actResp, &wf)
	if !wf.DeepReasoning {
		t.Fatalf("expected deepReasoning=true after deep_toggle, got %+v", wf)
	}

	// GET /jobs/{jobId}/transcript returns empty arrays cleanly for unknown ID.
	trResp := doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+created.ID+"/jobs/sub1/transcript", "tok", nil)
	if trResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /transcript = %d", trResp.StatusCode)
	}

	// Verify WebUIContext.AskQuestions round-trips structured answers cleanly.
	var emittedReq UIRequest
	reqCh := make(chan UIRequest, 1)
	ui := NewWebUIContext(func(msgType string, payload any) {
		if msgType == "ui_request" {
			if r, ok := payload.(UIRequest); ok {
				reqCh <- r
			}
		}
	})
	done := make(chan extension.AskQuestionsResponse, 1)
	go func() {
		resp, err := ui.AskQuestions(context.Background(), extension.AskQuestionsRequest{
			Title: "Test Q",
			Questions: []extension.AskQuestionItem{{
				ID:       "q1",
				Question: "Pick one",
				Options:  []extension.AskQuestionOption{{Label: "A", Recommended: true}, {Label: "B"}},
			}},
		})
		if err != nil {
			t.Errorf("AskQuestions error: %v", err)
		}
		done <- resp
	}()
	emittedReq = <-reqCh
	if emittedReq.Kind != "ask_questions" || len(emittedReq.Questions) != 1 {
		t.Fatalf("unexpected AskQuestions UIRequest: %+v", emittedReq)
	}
	ui.Resolve(UIResponse{
		ID: emittedReq.ID,
		Answers: []extension.AskQuestionAnswer{{
			ID:       "q1",
			Question: "Pick one",
			Selected: []string{"A"},
		}},
	})
	got := <-done
	if got.Cancelled || len(got.Answers) != 1 || len(got.Answers[0].Selected) != 1 || got.Answers[0].Selected[0] != "A" {
		t.Fatalf("unexpected AskQuestionsResponse: %+v", got)
	}
}

// TestCreateSessionWithInitialModelAndThinking verifies that POST /api/sessions applies optional
// initial provider/modelId/thinkingLevel from the hero composer and that static favicon assets are
// served directly rather than rewritten to index.html.
func TestCreateSessionWithInitialModelAndThinking(t *testing.T) {
	agentDir := filepath.Join(t.TempDir(), "agent")
	if err := os.MkdirAll(agentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agentDir, "auth.json"), []byte(`{
  "anthropic": {"type": "api_key", "key": "sk-ant-test-key"}
}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cwd := t.TempDir()
	_, ts := newTestServer(t, Options{
		AgentDir: agentDir,
		Token:    "tok",
		WebFS: fstest.MapFS{
			"index.html":  &fstest.MapFile{Data: []byte("<!doctype html><title>microPi</title>")},
			"favicon.ico": &fstest.MapFile{Data: []byte("ICO_BYTES")},
		},
	})

	// Static favicon loads without token and is not rewritten to index.html.
	favResp := doReq(t, http.MethodGet, ts.URL+"/favicon.ico", "", nil)
	if favResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /favicon.ico = %d, want 200", favResp.StatusCode)
	}
	favBody, _ := io.ReadAll(favResp.Body)
	_ = favResp.Body.Close()
	if string(favBody) != "ICO_BYTES" {
		t.Fatalf("GET /favicon.ico body = %q, want ICO_BYTES", string(favBody))
	}

	// Pick an available model (and an unavailable one) from the daemon's own catalog.
	modelsResp := doReq(t, http.MethodGet, ts.URL+"/api/models", "tok", nil)
	if modelsResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/models = %d, want 200", modelsResp.StatusCode)
	}
	type catModel struct {
		Provider  string `json:"provider"`
		ID        string `json:"id"`
		Available bool   `json:"available"`
		Reasoning bool   `json:"reasoning"`
	}
	var catalog struct {
		Models []catModel `json:"models"`
	}
	decodeJSON(t, modelsResp, &catalog)
	var picked, unavailable *catModel
	for i := range catalog.Models {
		m := &catalog.Models[i]
		if m.Available && (picked == nil || (!picked.Reasoning && m.Reasoning)) {
			picked = m
		}
		if !m.Available && unavailable == nil {
			unavailable = m
		}
	}
	if picked == nil {
		t.Fatalf("expected at least one available model for configured anthropic auth")
	}

	createResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{
		"cwd":           cwd,
		"provider":      picked.Provider,
		"modelId":       picked.ID,
		"thinkingLevel": "low",
	})
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/sessions = %d, want 201", createResp.StatusCode)
	}
	var created struct {
		ID            string `json:"id"`
		ThinkingLevel string `json:"thinkingLevel"`
		Model         *struct {
			Provider string `json:"provider"`
			ID       string `json:"id"`
		} `json:"model"`
	}
	decodeJSON(t, createResp, &created)
	if created.Model == nil || created.Model.Provider != picked.Provider || created.Model.ID != picked.ID {
		t.Fatalf("created session model = %+v, want %s/%s", created.Model, picked.Provider, picked.ID)
	}
	if picked.Reasoning && created.ThinkingLevel != "low" {
		t.Fatalf("created session thinkingLevel = %q, want low", created.ThinkingLevel)
	}

	if unavailable != nil {
		badResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{
			"cwd":      cwd,
			"provider": unavailable.Provider,
			"modelId":  unavailable.ID,
		})
		if badResp.StatusCode != http.StatusBadRequest {
			t.Fatalf("POST /api/sessions with unconfigured provider = %d, want 400", badResp.StatusCode)
		}
		_ = badResp.Body.Close()
	}
}

// TestLocalModelProviderProbeSaveRefreshAndDelete verifies local LLM auto-discovery, /v1 probe
// normalization, models.json preservation of unrelated entries, live ModelRegistry refresh on
// already-open sessions, secret key masking, and clean deletion.
func TestLocalModelProviderProbeSaveRefreshAndDelete(t *testing.T) {
	mockLocal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]any{
					{"id": "qwen2.5-coder:7b", "context_length": 32768},
					{"id": "qwen3:8b"},
				},
			})
		case "/api/show":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"model_info":   map[string]any{"qwen3.context_length": 65536},
				"capabilities": []string{"completion", "thinking"},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer mockLocal.Close()

	agentDir := filepath.Join(t.TempDir(), "agent")
	if err := os.MkdirAll(agentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Pre-seed models.json with an unrelated override to verify preservation.
	if err := os.WriteFile(filepath.Join(agentDir, "models.json"), []byte(`{
  "providers": {
    "openai": {
      "modelOverrides": {
        "gpt-5.5": {"contextWindow": 200000}
      }
    }
  }
}`), 0o600); err != nil {
		t.Fatal(err)
	}

	srv, ts := newTestServer(t, Options{AgentDir: agentDir, Token: "tok"})
	srv.localPresets = []localServerPreset{
		{ID: "ollama", Label: "Ollama", BaseURL: mockLocal.URL + "/v1", API: "openai-completions"},
	}

	// 1. Auto-discovery detects the mock local server.
	discResp := doReq(t, http.MethodGet, ts.URL+"/api/providers/discover", "tok", nil)
	if discResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/providers/discover = %d, want 200", discResp.StatusCode)
	}
	var disc struct {
		Servers []DiscoveredLocalServer `json:"servers"`
	}
	decodeJSON(t, discResp, &disc)
	if len(disc.Servers) != 1 || disc.Servers[0].PresetID != "ollama" || disc.Servers[0].AlreadyConfigured || len(disc.Servers[0].Models) != 2 {
		t.Fatalf("unexpected discovery result: %+v", disc.Servers)
	}

	// 2. Probing a bare URL (without /v1) normalizes to /v1 and infers reasoning on qwen3.
	probeResp := doReq(t, http.MethodPost, ts.URL+"/api/providers/probe", "tok", map[string]string{
		"baseUrl": mockLocal.URL,
	})
	if probeResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/providers/probe = %d, want 200", probeResp.StatusCode)
	}
	var probe probeResult
	decodeJSON(t, probeResp, &probe)
	if !probe.Reachable || probe.NormalizedBaseURL != mockLocal.URL+"/v1" || len(probe.Models) != 2 {
		t.Fatalf("unexpected probe result: %+v", probe)
	}
	foundReasoning := false
	for _, m := range probe.Models {
		if m.ID == "qwen3:8b" && m.Reasoning {
			foundReasoning = true
		}
	}
	if !foundReasoning {
		t.Fatalf("expected qwen3:8b reasoning=true in %+v", probe.Models)
	}

	// 3. Create an open session BEFORE saving the local provider.
	cwd := t.TempDir()
	openResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{"cwd": cwd})
	if openResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/sessions = %d, want 201", openResp.StatusCode)
	}
	var openSess struct {
		ID string `json:"id"`
	}
	decodeJSON(t, openResp, &openSess)

	// 4. Save the local provider and verify models.json + live catalog + open-session refresh.
	putResp := doReq(t, http.MethodPut, ts.URL+"/api/providers/custom/ollama", "tok", map[string]any{
		"baseUrl": probe.NormalizedBaseURL,
		"api":     "openai-completions",
		"apiKey":  "sk-secret-local-token",
		"models":  probe.Models,
	})
	if putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/providers/custom/ollama = %d, want 200", putResp.StatusCode)
	}
	putBody, _ := io.ReadAll(putResp.Body)
	_ = putResp.Body.Close()
	if strings.Contains(string(putBody), "sk-secret-local-token") {
		t.Fatalf("PUT response leaked literal apiKey: %s", putBody)
	}

	// GET /api/models lists ollama/qwen3:8b as available immediately.
	modelsResp := doReq(t, http.MethodGet, ts.URL+"/api/models", "tok", nil)
	var catalog struct {
		Models []struct {
			Provider  string `json:"provider"`
			ID        string `json:"id"`
			Available bool   `json:"available"`
			Reasoning bool   `json:"reasoning"`
		} `json:"models"`
	}
	decodeJSON(t, modelsResp, &catalog)
	foundAvail := false
	for _, m := range catalog.Models {
		if m.Provider == "ollama" && m.ID == "qwen3:8b" && m.Available && m.Reasoning {
			foundAvail = true
			break
		}
	}
	if !foundAvail {
		t.Fatalf("expected ollama/qwen3:8b available+reasoning in GET /api/models")
	}

	// Already-open session can switch to ollama/qwen3:8b immediately without reopening.
	switchResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+openSess.ID+"/model", "tok", map[string]string{
		"provider": "ollama",
		"modelId":  "qwen3:8b",
	})
	if switchResp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(switchResp.Body)
		_ = switchResp.Body.Close()
		t.Fatalf("POST /api/sessions/{id}/model = %d (%s), want 200", switchResp.StatusCode, raw)
	}
	_ = switchResp.Body.Close()

	// 5. Delete custom provider and confirm unrelated openai.modelOverrides stays intact.
	delResp := doReq(t, http.MethodDelete, ts.URL+"/api/providers/custom/ollama", "tok", nil)
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE /api/providers/custom/ollama = %d, want 200", delResp.StatusCode)
	}
	_ = delResp.Body.Close()

	afterJSON, err := readJSONObject(filepath.Join(agentDir, "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	provs, _ := afterJSON["providers"].(map[string]any)
	if _, stillThere := provs["ollama"]; stillThere {
		t.Fatalf("expected ollama removed from models.json, got %+v", provs)
	}
	if _, keptOpenAI := provs["openai"]; !keptOpenAI {
		t.Fatalf("expected unrelated openai override preserved in models.json, got %+v", provs)
	}
}

// TestWorkspacePatchAndSessionMetaPersistence verifies PATCH /api/workspaces/{id},
// PATCH /api/sessions/{id}/meta, and immediate listing of newly created empty sessions.
func TestWorkspacePatchAndSessionMetaPersistence(t *testing.T) {
	statePath := filepath.Join(t.TempDir(), "app", "state.json")
	repoDir := t.TempDir()
	_, ts := newTestServer(t, Options{StatePath: statePath, Token: "tok"})

	// Register a workspace.
	addResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]string{
		"path": repoDir,
		"name": "Alpha",
	})
	if addResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/workspaces = %d, want 201", addResp.StatusCode)
	}
	var ws Workspace
	decodeJSON(t, addResp, &ws)

	// Rename + pin workspace.
	patchResp := doReq(t, http.MethodPatch, ts.URL+"/api/workspaces/"+ws.ID, "tok", map[string]any{
		"name":   "Alpha Renamed",
		"pinned": true,
	})
	if patchResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH /api/workspaces/{id} = %d, want 200", patchResp.StatusCode)
	}
	var updated Workspace
	decodeJSON(t, patchResp, &updated)
	if updated.Name != "Alpha Renamed" || !updated.Pinned || updated.Archived {
		t.Fatalf("unexpected workspace after rename+pin: %+v", updated)
	}

	// Archiving automatically clears pinned.
	archResp := doReq(t, http.MethodPatch, ts.URL+"/api/workspaces/"+ws.ID, "tok", map[string]any{
		"archived": true,
	})
	if archResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH archive workspace = %d, want 200", archResp.StatusCode)
	}
	var archivedWS Workspace
	decodeJSON(t, archResp, &archivedWS)
	if !archivedWS.Archived || archivedWS.Pinned {
		t.Fatalf("expected archived=true pinned=false, got %+v", archivedWS)
	}

	// Empty name is rejected; unknown workspace returns 404.
	badResp := doReq(t, http.MethodPatch, ts.URL+"/api/workspaces/"+ws.ID, "tok", map[string]any{"name": "   "})
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("PATCH blank name = %d, want 400", badResp.StatusCode)
	}
	_ = badResp.Body.Close()

	missingResp := doReq(t, http.MethodPatch, ts.URL+"/api/workspaces/does-not-exist", "tok", map[string]any{"pinned": true})
	if missingResp.StatusCode != http.StatusNotFound {
		t.Fatalf("PATCH unknown workspace = %d, want 404", missingResp.StatusCode)
	}
	_ = missingResp.Body.Close()

	// Create a brand-new empty session and verify it appears immediately in GET /api/sessions.
	createResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{"cwd": repoDir})
	if createResp.StatusCode != http.StatusCreated {
		raw, _ := io.ReadAll(createResp.Body)
		_ = createResp.Body.Close()
		t.Fatalf("POST /api/sessions = %d (%s), want 201", createResp.StatusCode, raw)
	}
	var created struct {
		ID string `json:"id"`
	}
	decodeJSON(t, createResp, &created)
	if created.ID == "" {
		t.Fatalf("expected non-empty session id")
	}

	// Pin session and rename it, then verify GET /api/sessions reflects both immediately.
	metaResp := doReq(t, http.MethodPatch, ts.URL+"/api/sessions/"+created.ID+"/meta", "tok", map[string]any{
		"pinned": true,
	})
	if metaResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH session meta pin = %d, want 200", metaResp.StatusCode)
	}
	var meta struct {
		ID       string `json:"id"`
		Pinned   bool   `json:"pinned"`
		Archived bool   `json:"archived"`
	}
	decodeJSON(t, metaResp, &meta)
	if !meta.Pinned || meta.Archived {
		t.Fatalf("unexpected session meta after pin: %+v", meta)
	}

	renResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+created.ID+"/rename", "tok", map[string]string{
		"name": "Project Kickoff",
	})
	if renResp.StatusCode != http.StatusOK {
		t.Fatalf("POST session rename = %d, want 200", renResp.StatusCode)
	}
	_ = renResp.Body.Close()

	listResp := doReq(t, http.MethodGet, ts.URL+"/api/sessions", "tok", nil)
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/sessions = %d, want 200", listResp.StatusCode)
	}
	var listed struct {
		Sessions []SessionSummary `json:"sessions"`
	}
	decodeJSON(t, listResp, &listed)
	found := false
	for _, s := range listed.Sessions {
		if s.ID == created.ID {
			found = true
			if !s.Active || !s.Pinned || s.Archived || s.Name != "Project Kickoff" {
				t.Fatalf("unexpected listed session summary: %+v", s)
			}
		}
	}
	if !found {
		t.Fatalf("newly created empty session %s not returned by GET /api/sessions: %+v", created.ID, listed.Sessions)
	}

	// Archiving clears pinned and persists across StateStore reloads.
	metaArchResp := doReq(t, http.MethodPatch, ts.URL+"/api/sessions/"+created.ID+"/meta", "tok", map[string]any{
		"archived": true,
	})
	if metaArchResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH session meta archive = %d, want 200", metaArchResp.StatusCode)
	}
	decodeJSON(t, metaArchResp, &meta)
	if meta.Pinned || !meta.Archived {
		t.Fatalf("expected pinned=false archived=true, got %+v", meta)
	}

	reloaded, err := NewStateStore(statePath)
	if err != nil {
		t.Fatalf("reload state store: %v", err)
	}
	pinnedMap, archivedMap := reloaded.SessionFlags()
	if pinnedMap[created.ID] || !archivedMap[created.ID] {
		t.Fatalf("expected reloaded session archived=true pinned=false")
	}
	reloadedWS, ok := reloaded.GetWorkspace(ws.ID)
	if !ok || reloadedWS.Name != "Alpha Renamed" || !reloadedWS.Archived || reloadedWS.Pinned {
		t.Fatalf("unexpected reloaded workspace: ok=%v ws=%+v", ok, reloadedWS)
	}
}
