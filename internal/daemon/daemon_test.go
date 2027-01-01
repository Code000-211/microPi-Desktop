package daemon

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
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
	mustGit("config", "user.name", "Test")
	mustGit("config", "user.email", "test@example.com")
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
	prettyOutput := "Welcome to inference {gpu-node}\n{\n  \"pid\": 4219,\n  \"addr\": \"127.0.0.1:43210\",\n  \"token\": \"pretty-tok\",\n  \"startedAt\": \"2026-11-30T16:28:00Z\"\n}\nlogout {done}\n"
	disc, err = parseRemoteDiscoveryOutput(prettyOutput)
	if err != nil || disc.Addr != "127.0.0.1:43210" || disc.Token != "pretty-tok" {
		t.Fatalf("parseRemoteDiscoveryOutput pretty = (%+v, %v)", disc, err)
	}
	if _, err := parseRemoteDiscoveryOutput("no json here"); err == nil {
		t.Fatalf("expected error on missing JSON")
	}
	if _, err := parseRemoteDiscoveryOutput(`{"addr":"127.0.0.1:1"}`); err == nil {
		t.Fatalf("expected error on missing token")
	}

	// Verify RemoteBootstrapScript reuses a running daemon whose remote-daemon.json is pretty-printed.
	fakeHome := t.TempDir()
	discPath := filepath.Join(fakeHome, ".micropi", "app", "remote-daemon.json")
	if err := os.MkdirAll(filepath.Dir(discPath), 0o700); err != nil {
		t.Fatal(err)
	}
	rawDisc, err := json.MarshalIndent(map[string]any{
		"pid":       os.Getpid(),
		"addr":      "127.0.0.1:44123",
		"token":     "live-pretty-tok",
		"startedAt": time.Now().UTC(),
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(discPath, append(rawDisc, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
	bootCmd := exec.Command("sh", "-c", RemoteBootstrapScript())
	bootCmd.Env = append(os.Environ(), "HOME="+fakeHome)
	bootOut, err := bootCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("RemoteBootstrapScript reuse failed: %v (%s)", err, string(bootOut))
	}
	disc, err = parseRemoteDiscoveryOutput(string(bootOut))
	if err != nil || disc.Addr != "127.0.0.1:44123" || disc.Token != "live-pretty-tok" {
		t.Fatalf("RemoteBootstrapScript reuse parsed = (%+v, %v) from %q", disc, err, string(bootOut))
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

// TestSSHRemoteAutoDeploy guards platform probing, POSIX install/download scripts,
// and automatic remote upi-daemon deployment (same-arch stdin upload and cross-arch release download)
// when the initial SSH bootstrap reports a missing binary.
func TestSSHRemoteAutoDeploy(t *testing.T) {
	// 1. Platform parsing (with MOTD banners and unsupported platforms).
	gotOS, gotArch, err := parseRemotePlatform("Welcome to inference GPU host\nLast login: Mon\nUPI_PLATFORM:Linux:x86_64\n")
	if err != nil || gotOS != "linux" || gotArch != "amd64" {
		t.Fatalf("parseRemotePlatform(x86_64) = (%q, %q, %v), want (linux, amd64, nil)", gotOS, gotArch, err)
	}
	gotOS, gotArch, err = parseRemotePlatform("UPI_PLATFORM:Linux:aarch64\n")
	if err != nil || gotOS != "linux" || gotArch != "arm64" {
		t.Fatalf("parseRemotePlatform(aarch64) = (%q, %q, %v), want (linux, arm64, nil)", gotOS, gotArch, err)
	}
	if _, _, err := parseRemotePlatform("UPI_PLATFORM:Darwin:arm64\n"); err == nil {
		t.Fatalf("expected error for unsupported OS Darwin")
	}
	if _, _, err := parseRemotePlatform("UPI_PLATFORM:Linux:riscv64\n"); err == nil {
		t.Fatalf("expected error for unsupported arch riscv64")
	}
	if _, _, err := parseRemotePlatform("banner only"); err == nil {
		t.Fatalf("expected error when UPI_PLATFORM marker is absent")
	}

	// 2. Real POSIX shell execution of probe + stdin install scripts and syntax check of download script.
	probeOut, err := exec.Command("sh", "-c", RemotePlatformProbeScript()).CombinedOutput()
	if err != nil {
		t.Fatalf("RemotePlatformProbeScript failed: %v (%s)", err, string(probeOut))
	}
	probeStr := string(probeOut)
	if runtime.GOOS == "linux" {
		if _, _, err := parseRemotePlatform(probeStr); err != nil {
			t.Fatalf("parseRemotePlatform(real probe %q) failed: %v", probeStr, err)
		}
	} else {
		hasMarker := false
		for _, line := range strings.Split(probeStr, "\n") {
			if strings.HasPrefix(strings.TrimSpace(line), "UPI_PLATFORM:") {
				hasMarker = true
				break
			}
		}
		if !hasMarker {
			t.Fatalf("RemotePlatformProbeScript output %q missing UPI_PLATFORM: prefix", probeStr)
		}
		if _, _, err := parseRemotePlatform(probeStr); err == nil || !strings.Contains(err.Error(), "Linux only") {
			t.Fatalf("parseRemotePlatform(real probe %q) err = %v, want unsupported-OS (Linux only) error", probeStr, err)
		}
	}

	fakeHome := t.TempDir()
	fakeBinary := []byte("#!/bin/sh\necho upi-daemon-fake\n")
	installCmd := exec.Command("sh", "-c", RemoteInstallFromStdinScript())
	installCmd.Env = append(os.Environ(), "HOME="+fakeHome)
	installCmd.Stdin = bytes.NewReader(fakeBinary)
	if out, err := installCmd.CombinedOutput(); err != nil {
		t.Fatalf("RemoteInstallFromStdinScript failed: %v (%s)", err, string(out))
	}
	installedPath := filepath.Join(fakeHome, ".local", "bin", "upi-daemon")
	gotBin, err := os.ReadFile(installedPath)
	if err != nil {
		t.Fatalf("read installed binary: %v", err)
	}
	if !bytes.Equal(gotBin, fakeBinary) {
		t.Fatalf("installed binary bytes mismatch: got %q, want %q", gotBin, fakeBinary)
	}
	info, err := os.Stat(installedPath)
	if err != nil || info.Mode().Perm() != 0o755 {
		t.Fatalf("installed binary mode = %v (err=%v), want 0755", info.Mode().Perm(), err)
	}

	// Empty stdin must fail and must not overwrite the previously installed binary.
	emptyCmd := exec.Command("sh", "-c", RemoteInstallFromStdinScript())
	emptyCmd.Env = append(os.Environ(), "HOME="+fakeHome)
	emptyCmd.Stdin = bytes.NewReader(nil)
	if err := emptyCmd.Run(); err == nil {
		t.Fatalf("RemoteInstallFromStdinScript expected error on empty stdin")
	}
	stillBin, err := os.ReadFile(installedPath)
	if err != nil || !bytes.Equal(stillBin, fakeBinary) {
		t.Fatalf("empty stdin corrupted existing binary: %q (err=%v)", stillBin, err)
	}

	for _, arch := range []string{"amd64", "arm64"} {
		dlScript, err := RemoteDownloadScript(arch)
		if err != nil {
			t.Fatalf("RemoteDownloadScript(%q) unexpected err: %v", arch, err)
		}
		if !strings.Contains(dlScript, "upi-daemon-linux-"+arch) || !strings.Contains(dlScript, "SHA256SUMS") {
			t.Fatalf("RemoteDownloadScript(%q) missing expected asset/checksum references: %s", arch, dlScript)
		}
		inner := strings.TrimSuffix(strings.TrimPrefix(dlScript, "sh -lc '"), "'")
		check := exec.Command("sh", "-n")
		check.Stdin = strings.NewReader(inner)
		if out, err := check.CombinedOutput(); err != nil {
			t.Fatalf("RemoteDownloadScript(%q) invalid POSIX shell syntax: %v (%s)", arch, err, string(out))
		}
	}
	if _, err := RemoteDownloadScript("386"); err == nil {
		t.Fatalf("RemoteDownloadScript(386) expected error")
	}

	// 3. Same-arch auto-deploy streams the local binary over SSH stdin and retries bootstrap.
	t.Run("same_arch_streams_local_binary", func(t *testing.T) {
		localBin := filepath.Join(t.TempDir(), "upi-daemon")
		payload := []byte("ELF-fake-static-upi-daemon-bytes")
		if err := os.WriteFile(localBin, payload, 0o755); err != nil {
			t.Fatal(err)
		}

		var calls []string
		var uploaded []byte
		mgr := &SSHTunnelManager{
			localOS:         "linux",
			localArch:       "amd64",
			localBinaryPath: func() (string, error) { return localBin, nil },
			runSSH: func(_ context.Context, stdin io.Reader, args ...string) ([]byte, error) {
				script := args[len(args)-1]
				calls = append(calls, script)
				switch len(calls) {
				case 1:
					if script != RemoteBootstrapScript() {
						t.Fatalf("call 1 expected RemoteBootstrapScript, got %s", script)
					}
					return []byte("upi-daemon not found on remote host\n"), errors.New("exit status 127")
				case 2:
					if script != RemotePlatformProbeScript() {
						t.Fatalf("call 2 expected RemotePlatformProbeScript, got %s", script)
					}
					return []byte("MOTD banner\nUPI_PLATFORM:Linux:x86_64\n"), nil
				case 3:
					if script != RemoteInstallFromStdinScript() {
						t.Fatalf("call 3 expected RemoteInstallFromStdinScript, got %s", script)
					}
					if stdin == nil {
						t.Fatalf("call 3 expected non-nil stdin")
					}
					var err error
					uploaded, err = io.ReadAll(stdin)
					if err != nil {
						t.Fatalf("read stdin: %v", err)
					}
					return nil, nil
				case 4:
					if script != RemoteBootstrapScript() {
						t.Fatalf("call 4 expected retry RemoteBootstrapScript, got %s", script)
					}
					return []byte(`{"addr":"127.0.0.1:41234","token":"remote-tok"}` + "\n"), nil
				default:
					t.Fatalf("unexpected SSH call #%d: %s", len(calls), script)
					return nil, nil
				}
			},
		}

		disc, err := mgr.runRemoteBootstrap(context.Background(), "inference")
		if err != nil {
			t.Fatalf("runRemoteBootstrap unexpected error: %v", err)
		}
		if disc.Addr != "127.0.0.1:41234" || disc.Token != "remote-tok" {
			t.Fatalf("unexpected discovery: %+v", disc)
		}
		if len(calls) != 4 {
			t.Fatalf("expected 4 SSH calls, got %d", len(calls))
		}
		if !bytes.Equal(uploaded, payload) {
			t.Fatalf("uploaded bytes = %q, want %q", uploaded, payload)
		}
	})

	// 4. Cross-arch auto-deploy downloads the matching Linux release binary instead of streaming local binary.
	t.Run("cross_arch_downloads_release_binary", func(t *testing.T) {
		wantDownload, err := RemoteDownloadScript("arm64")
		if err != nil {
			t.Fatal(err)
		}
		var calls int
		mgr := &SSHTunnelManager{
			localOS:   "linux",
			localArch: "amd64",
			runSSH: func(_ context.Context, stdin io.Reader, args ...string) ([]byte, error) {
				calls++
				script := args[len(args)-1]
				switch calls {
				case 1:
					return []byte("upi-daemon not found on remote host\n"), errors.New("exit status 127")
				case 2:
					return []byte("UPI_PLATFORM:Linux:aarch64\n"), nil
				case 3:
					if stdin != nil {
						t.Fatalf("cross-arch download should not pass stdin")
					}
					if script != wantDownload {
						t.Fatalf("call 3 expected RemoteDownloadScript(arm64), got %s", script)
					}
					return nil, nil
				case 4:
					return []byte(`{"addr":"127.0.0.1:45555","token":"arm-tok"}` + "\n"), nil
				default:
					t.Fatalf("unexpected call #%d", calls)
					return nil, nil
				}
			},
		}

		disc, err := mgr.runRemoteBootstrap(context.Background(), "arm-box")
		if err != nil {
			t.Fatalf("runRemoteBootstrap cross-arch error: %v", err)
		}
		if disc.Addr != "127.0.0.1:45555" || disc.Token != "arm-tok" || calls != 4 {
			t.Fatalf("unexpected result: disc=%+v calls=%d", disc, calls)
		}
	})

	// 5. Unsupported remote OS fails cleanly after probing without attempting install or retry.
	t.Run("unsupported_remote_os_fails_cleanly", func(t *testing.T) {
		var calls int
		mgr := &SSHTunnelManager{
			localOS:   "linux",
			localArch: "amd64",
			runSSH: func(_ context.Context, _ io.Reader, _ ...string) ([]byte, error) {
				calls++
				switch calls {
				case 1:
					return []byte("upi-daemon not found on remote host\n"), errors.New("exit status 127")
				case 2:
					return []byte("UPI_PLATFORM:Darwin:arm64\n"), nil
				default:
					t.Fatalf("unexpected call #%d after unsupported OS", calls)
					return nil, nil
				}
			},
		}

		_, err := mgr.runRemoteBootstrap(context.Background(), "mac-box")
		if err == nil || !strings.Contains(err.Error(), "Linux only") {
			t.Fatalf("expected Linux-only error, got %v", err)
		}
		if calls != 2 {
			t.Fatalf("expected 2 SSH calls, got %d", calls)
		}
	})

	// 6. Auth/network errors on initial bootstrap do not trigger deploy attempts.
	t.Run("non_missing_error_does_not_deploy", func(t *testing.T) {
		var calls int
		mgr := &SSHTunnelManager{
			localOS:   "linux",
			localArch: "amd64",
			runSSH: func(_ context.Context, _ io.Reader, _ ...string) ([]byte, error) {
				calls++
				return []byte("Permission denied (publickey)."), errors.New("exit status 255")
			},
		}

		_, err := mgr.runRemoteBootstrap(context.Background(), "locked-box")
		if err == nil || !strings.Contains(err.Error(), "Permission denied") {
			t.Fatalf("expected Permission denied error, got %v", err)
		}
		if calls != 1 {
			t.Fatalf("expected 1 SSH call, got %d", calls)
		}
	})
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
	for {
		if err := conn.ReadJSON(&env); err != nil {
			t.Fatalf("read session_meta frame: %v", err)
		}
		if env.Type == "session_meta" {
			break
		}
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
	for _, want := range []string{"grill-me", "plan", "formal-design", "goal", "hydra", "teamwork", "swarm"} {
		if !found[want] {
			t.Fatalf("missing built-in command /%s in %+v", want, cmds.Commands)
		}
	}

	// Execute a workflow action via POST /workflow/action and verify it returns a valid snapshot.
	actResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+created.ID+"/workflow/action", "tok", map[string]any{
		"action": "plan_exit",
	})
	if actResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /workflow/action = %d", actResp.StatusCode)
	}
	var wf coding.WorkflowSnapshot
	decodeJSON(t, actResp, &wf)
	if wf.Plan != nil && wf.Plan.Active {
		t.Fatalf("expected plan inactive after plan_exit, got %+v", wf.Plan)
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

func TestCloudAuthProviderPutDeleteAndEnvStatus(t *testing.T) {
	agentDir := filepath.Join(t.TempDir(), "agent")
	_, ts := newTestServer(t, Options{AgentDir: agentDir, Token: "tok"})

	t.Setenv("OPENAI_API_KEY", "sk-openai-env-secret-value")

	// GET reports env-configured openai without leaking secret value.
	getResp := doReq(t, http.MethodGet, ts.URL+"/api/auth/providers", "tok", nil)
	if getResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/auth/providers = %d", getResp.StatusCode)
	}
	rawBody, _ := io.ReadAll(getResp.Body)
	_ = getResp.Body.Close()
	if strings.Contains(string(rawBody), "sk-openai-env-secret-value") {
		t.Fatalf("auth providers response leaked env secret")
	}
	var got struct {
		Providers []ProviderAuthStatus `json:"providers"`
	}
	if err := json.Unmarshal(rawBody, &got); err != nil {
		t.Fatal(err)
	}
	foundOpenAI := false
	for _, p := range got.Providers {
		if p.Provider == "openai" {
			foundOpenAI = true
			if !p.Configured || !p.EnvConfigured || p.Source != "environment" {
				t.Fatalf("unexpected openai status: %+v", p)
			}
		}
	}
	if !foundOpenAI {
		t.Fatalf("expected openai in providers list: %+v", got.Providers)
	}

	// Reject invalid provider id and empty apiKey.
	badIDResp := doReq(t, http.MethodPut, ts.URL+"/api/auth/providers/bad$id", "tok", map[string]string{"apiKey": "sk-123"})
	if badIDResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid provider id, got %d", badIDResp.StatusCode)
	}
	_ = badIDResp.Body.Close()

	badKeyResp := doReq(t, http.MethodPut, ts.URL+"/api/auth/providers/anthropic", "tok", map[string]string{"apiKey": "   "})
	if badKeyResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty apiKey, got %d", badKeyResp.StatusCode)
	}
	_ = badKeyResp.Body.Close()

	// PUT stores key in auth.json (0600) and never returns secret.
	putResp := doReq(t, http.MethodPut, ts.URL+"/api/auth/providers/anthropic", "tok", map[string]string{
		"apiKey": "sk-ant-secret-999",
	})
	if putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/auth/providers/anthropic = %d", putResp.StatusCode)
	}
	putRaw, _ := io.ReadAll(putResp.Body)
	_ = putResp.Body.Close()
	if strings.Contains(string(putRaw), "sk-ant-secret-999") {
		t.Fatalf("PUT response leaked secret apiKey")
	}
	var putParsed struct {
		Providers []ProviderAuthStatus `json:"providers"`
	}
	if err := json.Unmarshal(putRaw, &putParsed); err != nil {
		t.Fatal(err)
	}
	foundAnt := false
	for _, p := range putParsed.Providers {
		if p.Provider == "anthropic" {
			foundAnt = true
			if !p.Configured || p.Source != "stored" || p.Kind != "api_key" {
				t.Fatalf("unexpected anthropic status after PUT: %+v", p)
			}
		}
	}
	if !foundAnt {
		t.Fatalf("anthropic missing after PUT")
	}
	info, err := os.Stat(filepath.Join(agentDir, "auth.json"))
	if err != nil {
		t.Fatalf("auth.json not created: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("auth.json mode = %o, want 0600", info.Mode().Perm())
	}

	// DELETE removes stored key cleanly.
	delResp := doReq(t, http.MethodDelete, ts.URL+"/api/auth/providers/anthropic", "tok", nil)
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE /api/auth/providers/anthropic = %d", delResp.StatusCode)
	}
	var delParsed struct {
		Providers []ProviderAuthStatus `json:"providers"`
	}
	decodeJSON(t, delResp, &delParsed)
	for _, p := range delParsed.Providers {
		if p.Provider == "anthropic" && p.Source == "stored" {
			t.Fatalf("expected anthropic stored credential to be removed: %+v", p)
		}
	}
}

func TestSessionChatImageValidationAndForwarding(t *testing.T) {
	_, ts := newTestServer(t, Options{Token: "tok"})
	cwd := t.TempDir()

	createResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{"cwd": cwd})
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/sessions = %d", createResp.StatusCode)
	}
	var created struct {
		ID string `json:"id"`
	}
	decodeJSON(t, createResp, &created)

	validPNG := base64.StdEncoding.EncodeToString([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})

	// Empty text and empty images -> 400.
	resp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+created.ID+"/steer", "tok", map[string]any{"text": ""})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty steer = %d, want 400", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// Disallowed MIME -> 400.
	resp = doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+created.ID+"/steer", "tok", map[string]any{
		"images": []map[string]string{{"data": validPNG, "mimeType": "image/svg+xml"}},
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("disallowed mime = %d, want 400", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// Invalid base64 -> 400.
	resp = doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+created.ID+"/followup", "tok", map[string]any{
		"images": []map[string]string{{"data": "!!!not-base64!!!", "mimeType": "image/png"}},
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid base64 = %d, want 400", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// Valid image with empty text accepted on /steer, /followup, and /prompt (also accepting "text" on /prompt).
	resp = doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+created.ID+"/steer", "tok", map[string]any{
		"images": []map[string]string{{"data": validPNG, "mimeType": "image/png"}},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("image-only steer = %d, want 200", resp.StatusCode)
	}
	_ = resp.Body.Close()

	resp = doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+created.ID+"/followup", "tok", map[string]any{
		"prompt": "follow up via prompt key",
		"images": []map[string]string{{"data": validPNG, "mimeType": "image/webp"}},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("followup with image = %d, want 200", resp.StatusCode)
	}
	_ = resp.Body.Close()

	resp = doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+created.ID+"/prompt", "tok", map[string]any{
		"text":   "",
		"images": []map[string]string{{"data": validPNG, "mimeType": "image/jpeg"}},
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("image-only prompt = %d, want 202", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// Oversized body (> 20 MiB) -> 413 Request Entity Too Large.
	var bigBuf bytes.Buffer
	bigBuf.WriteString(`{"text":"`)
	bigBuf.Write(bytes.Repeat([]byte("A"), (20<<20)+1024))
	bigBuf.WriteString(`"}`)
	bigReq, err := http.NewRequest(http.MethodPost, ts.URL+"/api/sessions/"+created.ID+"/steer", &bigBuf)
	if err != nil {
		t.Fatal(err)
	}
	bigReq.Header.Set("Authorization", "Bearer tok")
	bigReq.Header.Set("Content-Type", "application/json")
	bigResp, err := http.DefaultClient.Do(bigReq)
	if err != nil {
		t.Fatal(err)
	}
	if bigResp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized body = %d, want 413", bigResp.StatusCode)
	}
	_ = bigResp.Body.Close()
}

func TestFSListFolderPicker(t *testing.T) {
	_, ts := newTestServer(t, Options{Token: "tok"})
	root := t.TempDir()

	for _, dir := range []string{"Beta", "alpha", "wt-dir", ".hidden-dir"} {
		if err := os.Mkdir(filepath.Join(root, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(root, "alpha", ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "wt-dir", ".git"), []byte("gitdir: ../alpha/.git/worktrees/wt\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "plain.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = os.Symlink("/nonexistent/target/for/test", filepath.Join(root, "broken-link"))

	// Unauthenticated -> 401.
	unauth := doReq(t, http.MethodGet, ts.URL+"/api/fs/list?path="+url.QueryEscape(root), "", nil)
	if unauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth GET /api/fs/list = %d, want 401", unauth.StatusCode)
	}
	_ = unauth.Body.Close()

	// Default showHidden=0 excludes hidden dirs, regular files, and broken symlinks.
	resp := doReq(t, http.MethodGet, ts.URL+"/api/fs/list?path="+url.QueryEscape(root), "tok", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/fs/list = %d", resp.StatusCode)
	}
	var listed struct {
		Path    string       `json:"path"`
		Parent  string       `json:"parent"`
		Home    string       `json:"home"`
		Entries []FSDirEntry `json:"entries"`
	}
	decodeJSON(t, resp, &listed)
	if listed.Path != filepath.Clean(root) || listed.Parent != filepath.Dir(filepath.Clean(root)) {
		t.Fatalf("unexpected path/parent: %+v", listed)
	}
	if len(listed.Entries) != 3 {
		t.Fatalf("expected 3 entries, got %+v", listed.Entries)
	}
	if listed.Entries[0].Name != "alpha" || !listed.Entries[0].IsGit ||
		listed.Entries[1].Name != "Beta" || listed.Entries[1].IsGit ||
		listed.Entries[2].Name != "wt-dir" || !listed.Entries[2].IsGit {
		t.Fatalf("unexpected entries order/isGit: %+v", listed.Entries)
	}

	// showHidden=1 includes .hidden-dir.
	hidResp := doReq(t, http.MethodGet, ts.URL+"/api/fs/list?path="+url.QueryEscape(root)+"&showHidden=1", "tok", nil)
	if hidResp.StatusCode != http.StatusOK {
		t.Fatalf("showHidden=1 = %d", hidResp.StatusCode)
	}
	var hidListed struct {
		Entries []FSDirEntry `json:"entries"`
	}
	decodeJSON(t, hidResp, &hidListed)
	if len(hidListed.Entries) != 4 {
		t.Fatalf("expected 4 entries with showHidden=1, got %+v", hidListed.Entries)
	}

	// Empty path and ~ resolve to $HOME.
	home, _ := os.UserHomeDir()
	for _, q := range []string{"", "?path=~"} {
		hResp := doReq(t, http.MethodGet, ts.URL+"/api/fs/list"+q, "tok", nil)
		if hResp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/fs/list%s = %d", q, hResp.StatusCode)
		}
		var hListed struct {
			Path string `json:"path"`
			Home string `json:"home"`
		}
		decodeJSON(t, hResp, &hListed)
		if home != "" && hListed.Path != filepath.Clean(home) {
			t.Fatalf("GET /api/fs/list%s path=%q, want %q", q, hListed.Path, filepath.Clean(home))
		}
	}

	// Root "/" has empty parent.
	rootResp := doReq(t, http.MethodGet, ts.URL+"/api/fs/list?path=/", "tok", nil)
	if rootResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/fs/list?path=/ = %d", rootResp.StatusCode)
	}
	var rootListed struct {
		Parent string `json:"parent"`
	}
	decodeJSON(t, rootResp, &rootListed)
	if rootListed.Parent != "" {
		t.Fatalf("expected empty parent for /, got %q", rootListed.Parent)
	}

	// Regular file -> 400; nonexistent -> 404.
	fileResp := doReq(t, http.MethodGet, ts.URL+"/api/fs/list?path="+url.QueryEscape(filepath.Join(root, "plain.txt")), "tok", nil)
	if fileResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("regular file = %d, want 400", fileResp.StatusCode)
	}
	_ = fileResp.Body.Close()

	missingResp := doReq(t, http.MethodGet, ts.URL+"/api/fs/list?path="+url.QueryEscape(filepath.Join(root, "no-such-dir")), "tok", nil)
	if missingResp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing dir = %d, want 404", missingResp.StatusCode)
	}
	_ = missingResp.Body.Close()
}

func TestSessionWSKeepalivePingPong(t *testing.T) {
	origPing, origPong := wsPingInterval, wsPongWait
	wsPingInterval = 40 * time.Millisecond
	wsPongWait = 200 * time.Millisecond
	t.Cleanup(func() {
		wsPingInterval = origPing
		wsPongWait = origPong
	})

	_, ts := newTestServer(t, Options{Token: "tok"})
	cwd := t.TempDir()
	createResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{"cwd": cwd})
	var created struct {
		ID string `json:"id"`
	}
	decodeJSON(t, createResp, &created)

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws/sessions/" + created.ID + "?token=tok&snapshot=0"

	// 1. Client responding with Pong stays alive past wsPongWait and receives >= 2 pings.
	conn1, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws1: %v", err)
	}
	defer func() { _ = conn1.Close() }()
	var pings atomic.Int32
	conn1.SetPingHandler(func(appData string) error {
		pings.Add(1)
		return conn1.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(time.Second))
	})
	readDone1 := make(chan error, 1)
	go func() {
		for {
			if _, _, err := conn1.ReadMessage(); err != nil {
				readDone1 <- err
				return
			}
		}
	}()
	time.Sleep(320 * time.Millisecond)
	select {
	case err := <-readDone1:
		t.Fatalf("ws1 closed unexpectedly despite pong replies: %v", err)
	default:
	}
	if pings.Load() < 2 {
		t.Fatalf("expected >= 2 pings, got %d", pings.Load())
	}
	_ = conn1.Close()

	// 2. Client ignoring Ping is disconnected by server after wsPongWait.
	conn2, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws2: %v", err)
	}
	defer func() { _ = conn2.Close() }()
	conn2.SetPingHandler(func(string) error { return nil }) // do not send Pong
	readDone2 := make(chan error, 1)
	go func() {
		for {
			if _, _, err := conn2.ReadMessage(); err != nil {
				readDone2 <- err
				return
			}
		}
	}()
	select {
	case <-readDone2:
	case <-time.After(1 * time.Second):
		t.Fatalf("expected server to close unresponsive WS after wsPongWait")
	}
}

func TestSessionDeleteAndLockEnforcement(t *testing.T) {
	agentDir := filepath.Join(t.TempDir(), "agent")
	srv, ts := newTestServer(t, Options{AgentDir: agentDir, Token: "tok"})
	cwd := t.TempDir()

	// Create session, pin it, then DELETE -> 200, removed from disk and state.
	createResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{"cwd": cwd})
	var created struct {
		ID   string `json:"id"`
		Path string `json:"path"`
	}
	decodeJSON(t, createResp, &created)
	pinResp := doReq(t, http.MethodPatch, ts.URL+"/api/sessions/"+created.ID+"/meta", "tok", map[string]any{"pinned": true})
	_ = pinResp.Body.Close()

	delResp := doReq(t, http.MethodDelete, ts.URL+"/api/sessions/"+created.ID, "tok", nil)
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE /api/sessions/%s = %d", created.ID, delResp.StatusCode)
	}
	var delOut struct {
		Deleted bool   `json:"deleted"`
		ID      string `json:"id"`
	}
	decodeJSON(t, delResp, &delOut)
	if !delOut.Deleted || delOut.ID != created.ID {
		t.Fatalf("unexpected delete response: %+v", delOut)
	}
	if created.Path != "" {
		if _, err := os.Stat(created.Path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected session JSONL to be removed, stat err=%v", err)
		}
		if _, err := os.Stat(LockPath(created.Path)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected lockfile to be removed, stat err=%v", err)
		}
	}
	pinnedMap, _ := srv.state.SessionFlags()
	if pinnedMap[created.ID] {
		t.Fatalf("expected deleted session to be cleaned from pinned state")
	}

	// Missing session -> 404.
	missingResp := doReq(t, http.MethodDelete, ts.URL+"/api/sessions/does-not-exist", "tok", nil)
	if missingResp.StatusCode != http.StatusNotFound {
		t.Fatalf("DELETE missing = %d, want 404", missingResp.StatusCode)
	}
	_ = missingResp.Body.Close()

	// Externally locked persisted session (both closed-in-hub and opened read-only) -> 423 Locked.
	svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{CWD: cwd, AgentDir: agentDir})
	if err != nil {
		t.Fatal(err)
	}
	sm, err := coding.SessionManagerFor(svcs, coding.SessionStartOptions{})
	if err != nil {
		svcs.Close()
		t.Fatal(err)
	}
	if _, err := sm.AppendMessage(agent.AgentMessage{
		User: &agent.UserMessage{Role: agent.RoleUser, Content: ai.UserText("cli active"), Timestamp: time.Now().UnixMilli()},
	}); err != nil {
		svcs.Close()
		t.Fatal(err)
	}
	cliID := sm.ID()
	cliPath := sm.Path()
	svcs.Close()

	extLock := flock.New(LockPath(cliPath))
	ok, err := extLock.TryLock()
	if err != nil || !ok {
		t.Fatalf("external flock failed: ok=%v err=%v", ok, err)
	}
	defer func() { _ = extLock.Unlock() }()

	// Case A: closed in hub -> 423 Locked, JSONL remains on disk.
	lockedResp := doReq(t, http.MethodDelete, ts.URL+"/api/sessions/"+cliID, "tok", nil)
	if lockedResp.StatusCode != http.StatusLocked {
		t.Fatalf("DELETE closed externally locked = %d, want 423", lockedResp.StatusCode)
	}
	_ = lockedResp.Body.Close()
	if _, err := os.Stat(cliPath); err != nil {
		t.Fatalf("JSONL must remain intact on 423: %v", err)
	}

	// Case B: opened read-only in hub -> 423 Locked, JSONL remains on disk.
	openResp := doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+cliID, "tok", nil)
	if openResp.StatusCode != http.StatusOK {
		t.Fatalf("GET locked session = %d, want 200", openResp.StatusCode)
	}
	var openDetail map[string]any
	decodeJSON(t, openResp, &openDetail)
	if openDetail["readOnly"] != true {
		t.Fatalf("expected readOnly=true for externally flocked session, got %+v", openDetail)
	}
	archResp := doReq(t, http.MethodPatch, ts.URL+"/api/sessions/"+cliID+"/meta", "tok", map[string]any{"archived": true})
	if archResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH archive cliID = %d, want 200", archResp.StatusCode)
	}
	_ = archResp.Body.Close()

	lockedResp2 := doReq(t, http.MethodDelete, ts.URL+"/api/sessions/"+cliID, "tok", nil)
	if lockedResp2.StatusCode != http.StatusLocked {
		t.Fatalf("DELETE open read-only = %d, want 423", lockedResp2.StatusCode)
	}
	_ = lockedResp2.Body.Close()
	if _, err := os.Stat(cliPath); err != nil {
		t.Fatalf("JSONL must remain intact on open read-only 423: %v", err)
	}

	// Case C: once external flock is released, DELETE re-probes the lock and succeeds without /takeover.
	if err := extLock.Unlock(); err != nil {
		t.Fatalf("unlock external flock: %v", err)
	}
	delAfterUnlock := doReq(t, http.MethodDelete, ts.URL+"/api/sessions/"+cliID, "tok", nil)
	if delAfterUnlock.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(delAfterUnlock.Body)
		_ = delAfterUnlock.Body.Close()
		t.Fatalf("DELETE previously read-only session after flock release = %d (%s), want 200", delAfterUnlock.StatusCode, string(raw))
	}
	var delROOut struct {
		Deleted bool   `json:"deleted"`
		ID      string `json:"id"`
	}
	decodeJSON(t, delAfterUnlock, &delROOut)
	if !delROOut.Deleted || delROOut.ID != cliID {
		t.Fatalf("unexpected delete response after flock release: %+v", delROOut)
	}
	if _, err := os.Stat(cliPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected JSONL removed after flock release delete, stat err=%v", err)
	}
	if _, err := os.Stat(LockPath(cliPath)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected lockfile removed after flock release delete, stat err=%v", err)
	}
	pinnedMap2, archivedMap2 := srv.state.SessionFlags()
	if pinnedMap2[cliID] || archivedMap2[cliID] {
		t.Fatalf("expected deleted session cleaned from pinned/archived state: pinned=%v archived=%v", pinnedMap2[cliID], archivedMap2[cliID])
	}
}

// TestConcurrentSessionDelete guards that concurrent DELETE /api/sessions/{id} requests
// return exactly one 200 OK and 404 Not Found for all other callers, leaving neither
// .jsonl nor an orphaned .lock file on disk.
func TestConcurrentSessionDelete(t *testing.T) {
	agentDir := filepath.Join(t.TempDir(), "agent")
	_, ts := newTestServer(t, Options{AgentDir: agentDir, Token: "tok"})
	cwd := t.TempDir()

	makePersisted := func(label string) (string, string) {
		t.Helper()
		svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{
			CWD:      cwd,
			AgentDir: agentDir,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer svcs.Close()
		sm, err := coding.SessionManagerFor(svcs, coding.SessionStartOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := sm.AppendMessage(agent.AgentMessage{
			User: &agent.UserMessage{
				Role:      agent.RoleUser,
				Content:   ai.UserText(label),
				Timestamp: time.Now().UnixMilli(),
			},
		}); err != nil {
			t.Fatal(err)
		}
		return sm.ID(), sm.Path()
	}

	runConcurrentDeletes := func(t *testing.T, id, path string) {
		t.Helper()
		const workers = 5
		statuses := make([]int, workers)
		errs := make([]error, workers)
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(workers)
		for i := range workers {
			go func(idx int) {
				defer wg.Done()
				<-start
				req, err := http.NewRequest(http.MethodDelete, ts.URL+"/api/sessions/"+id, nil)
				if err != nil {
					errs[idx] = err
					return
				}
				req.Header.Set("Authorization", "Bearer tok")
				resp, err := ts.Client().Do(req)
				if err != nil {
					errs[idx] = err
					return
				}
				statuses[idx] = resp.StatusCode
				_, _ = io.Copy(io.Discard, resp.Body)
				_ = resp.Body.Close()
			}(i)
		}
		close(start)
		wg.Wait()

		okCount, notFoundCount := 0, 0
		for i := range workers {
			if errs[i] != nil {
				t.Fatalf("worker %d request error: %v", i, errs[i])
			}
			switch statuses[i] {
			case http.StatusOK:
				okCount++
			case http.StatusNotFound:
				notFoundCount++
			default:
				t.Fatalf("worker %d unexpected status %d (all=%v)", i, statuses[i], statuses)
			}
		}
		if okCount != 1 || notFoundCount != workers-1 {
			t.Fatalf("concurrent DELETE %s statuses=%v, want 1x200 and %dx404", id, statuses, workers-1)
		}
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected %s to be absent after concurrent delete, stat err=%v", path, err)
		}
		if _, err := os.Stat(LockPath(path)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected lockfile %s to be absent after concurrent delete, stat err=%v", LockPath(path), err)
		}
	}

	t.Run("unopened_on_disk", func(t *testing.T) {
		for round := range 5 {
			id, path := makePersisted("unopened-concurrent")
			_ = round
			runConcurrentDeletes(t, id, path)
		}
	})

	t.Run("previously_readonly_after_flock_release", func(t *testing.T) {
		for round := range 5 {
			id, path := makePersisted("readonly-concurrent")
			_ = round
			extLock := flock.New(LockPath(path))
			locked, err := extLock.TryLock()
			if err != nil || !locked {
				t.Fatalf("external flock failed: locked=%v err=%v", locked, err)
			}

			// Open session in hub so it is cached as readOnly=true.
			getResp := doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+id, "tok", nil)
			if getResp.StatusCode != http.StatusOK {
				_ = extLock.Unlock()
				t.Fatalf("GET locked session = %d, want 200", getResp.StatusCode)
			}
			var detail map[string]any
			decodeJSON(t, getResp, &detail)
			if detail["readOnly"] != true {
				_ = extLock.Unlock()
				t.Fatalf("expected readOnly=true, got %+v", detail)
			}

			// Release external flock without calling /takeover, then race 5 parallel DELETEs.
			if err := extLock.Unlock(); err != nil {
				t.Fatalf("unlock external flock: %v", err)
			}
			runConcurrentDeletes(t, id, path)
		}
	})
}

func TestSessionRetryValidation(t *testing.T) {
	agentDir := filepath.Join(t.TempDir(), "agent")
	_, ts := newTestServer(t, Options{AgentDir: agentDir, Token: "tok"})
	cwd := t.TempDir()

	// Empty session -> 400.
	createResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{"cwd": cwd})
	var created struct {
		ID string `json:"id"`
	}
	decodeJSON(t, createResp, &created)

	retryEmpty := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+created.ID+"/retry", "tok", nil)
	if retryEmpty.StatusCode != http.StatusBadRequest {
		t.Fatalf("retry empty = %d, want 400", retryEmpty.StatusCode)
	}
	_ = retryEmpty.Body.Close()

	// Helper to persist a session with a given final assistant stop reason.
	makePersisted := func(reason ai.StopReason) (string, string) {
		t.Helper()
		svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{CWD: cwd, AgentDir: agentDir})
		if err != nil {
			t.Fatal(err)
		}
		defer svcs.Close()
		sm, err := coding.SessionManagerFor(svcs, coding.SessionStartOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := sm.AppendMessage(agent.AgentMessage{
			User: &agent.UserMessage{Role: agent.RoleUser, Content: ai.UserText("hello"), Timestamp: time.Now().UnixMilli()},
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := sm.AppendMessage(agent.AgentMessage{
			Assistant: &agent.AssistantMessage{
				Role:       agent.RoleAssistant,
				Provider:   "anthropic",
				ModelID:    "claude-test",
				StopReason: reason,
				Timestamp:  time.Now().UnixMilli(),
			},
		}); err != nil {
			t.Fatal(err)
		}
		return sm.ID(), sm.Path()
	}

	// Completed normal turn -> 400.
	okID, _ := makePersisted(ai.StopReasonStop)
	retryOK := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+okID+"/retry", "tok", nil)
	if retryOK.StatusCode != http.StatusBadRequest {
		t.Fatalf("retry StopReasonStop = %d, want 400", retryOK.StatusCode)
	}
	_ = retryOK.Body.Close()

	// Externally locked failed session -> 423.
	lockedID, lockedPath := makePersisted(ai.StopReasonError)
	extLock := flock.New(LockPath(lockedPath))
	if ok, err := extLock.TryLock(); err != nil || !ok {
		t.Fatalf("external lock failed: %v", err)
	}
	defer func() { _ = extLock.Unlock() }()
	retryLocked := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+lockedID+"/retry", "tok", nil)
	if retryLocked.StatusCode != http.StatusLocked {
		t.Fatalf("retry locked = %d, want 423", retryLocked.StatusCode)
	}
	_ = retryLocked.Body.Close()

	// Failed turn on writable session -> 202 Accepted.
	failedID, _ := makePersisted(ai.StopReasonError)
	retryFailed := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+failedID+"/retry", "tok", nil)
	if retryFailed.StatusCode != http.StatusAccepted {
		t.Fatalf("retry StopReasonError = %d, want 202", retryFailed.StatusCode)
	}
	_ = retryFailed.Body.Close()
}

func TestGitStageUnstageDiscardCommitMergeAndPush(t *testing.T) {
	_, ts := newTestServer(t, Options{Token: "tok"})
	repo := t.TempDir()
	runCmd := func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, string(out))
		}
		return strings.TrimSpace(string(out))
	}

	runCmd(repo, "init", "-b", "main")
	runCmd(repo, "config", "user.email", "test@example.com")
	runCmd(repo, "config", "user.name", "Test")
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("line1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "b.txt"), []byte("beta\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runCmd(repo, "add", "a.txt", "b.txt")
	runCmd(repo, "commit", "-m", "initial")

	addResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]string{"path": repo})
	var ws Workspace
	decodeJSON(t, addResp, &ws)

	getDiff := func() []DiffFile {
		t.Helper()
		resp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+ws.ID+"/diff", "tok", nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /diff = %d", resp.StatusCode)
		}
		var out struct {
			Files []DiffFile `json:"files"`
		}
		decodeJSON(t, resp, &out)
		return out.Files
	}

	// 1. Modify a.txt, create untracked new.txt -> check 2-char porcelain fields.
	_ = os.WriteFile(filepath.Join(repo, "a.txt"), []byte("line1\nline2\n"), 0o644)
	_ = os.WriteFile(filepath.Join(repo, "new.txt"), []byte("brand new\n"), 0o644)
	files := getDiff()
	byPath := map[string]DiffFile{}
	for _, f := range files {
		byPath[f.Path] = f
	}
	if byPath["a.txt"].Staged || !byPath["a.txt"].Unstaged || byPath["a.txt"].WorktreeStatus != "M" {
		t.Fatalf("unexpected unstaged a.txt: %+v", byPath["a.txt"])
	}
	if !byPath["new.txt"].Untracked || byPath["new.txt"].Staged || !byPath["new.txt"].Unstaged || byPath["new.txt"].WorktreeStatus != "?" {
		t.Fatalf("unexpected untracked new.txt: %+v", byPath["new.txt"])
	}

	// Stage a.txt, modify again -> MM (both staged and unstaged).
	resp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/stage", "tok", map[string]any{"paths": []string{"a.txt"}})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("stage a.txt = %d", resp.StatusCode)
	}
	_ = resp.Body.Close()
	_ = os.WriteFile(filepath.Join(repo, "a.txt"), []byte("line1\nline2\nline3\n"), 0o644)
	files = getDiff()
	byPath = map[string]DiffFile{}
	for _, f := range files {
		byPath[f.Path] = f
	}
	if !byPath["a.txt"].Staged || !byPath["a.txt"].Unstaged || byPath["a.txt"].IndexStatus != "M" || byPath["a.txt"].WorktreeStatus != "M" {
		t.Fatalf("expected MM for a.txt, got %+v", byPath["a.txt"])
	}

	// Commit stagedOnly -> commits line2 only; line3 remains unstaged and new.txt stays untracked.
	resp = doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/commit", "tok", map[string]any{
		"message":    "staged only",
		"stagedOnly": true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("stagedOnly commit = %d", resp.StatusCode)
	}
	_ = resp.Body.Close()
	files = getDiff()
	byPath = map[string]DiffFile{}
	for _, f := range files {
		byPath[f.Path] = f
	}
	if byPath["a.txt"].Staged || !byPath["a.txt"].Unstaged {
		t.Fatalf("expected only unstaged diff on a.txt after stagedOnly commit, got %+v", byPath["a.txt"])
	}
	if !byPath["new.txt"].Untracked {
		t.Fatalf("expected new.txt to remain untracked, got %+v", byPath["new.txt"])
	}

	// Stage all, then unstage new.txt.
	resp = doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/stage", "tok", map[string]any{})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("stage all = %d", resp.StatusCode)
	}
	_ = resp.Body.Close()
	resp = doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/unstage", "tok", map[string]any{"paths": []string{"new.txt"}})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("unstage new.txt = %d", resp.StatusCode)
	}
	_ = resp.Body.Close()
	files = getDiff()
	byPath = map[string]DiffFile{}
	for _, f := range files {
		byPath[f.Path] = f
	}
	if !byPath["a.txt"].Staged || !byPath["new.txt"].Untracked {
		t.Fatalf("unexpected state after unstage new.txt: a=%+v new=%+v", byPath["a.txt"], byPath["new.txt"])
	}

	// 2. Discard tracked+staged a.txt, untracked trash.txt, newly staged staged-new.txt; reject traversal & escaping symlink.
	outsideFile := filepath.Join(t.TempDir(), "outside.txt")
	_ = os.WriteFile(outsideFile, []byte("keep me"), 0o644)
	_ = os.Symlink(outsideFile, filepath.Join(repo, "escape-link.txt"))
	_ = os.WriteFile(filepath.Join(repo, "trash.txt"), []byte("trash"), 0o644)
	_ = os.WriteFile(filepath.Join(repo, "staged-new.txt"), []byte("staged new"), 0o644)
	runCmd(repo, "add", "staged-new.txt")

	for _, bad := range [][]string{{"../escape.txt"}, {"escape-link.txt"}, {"."}} {
		dResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/discard", "tok", map[string]any{"paths": bad})
		if dResp.StatusCode != http.StatusBadRequest {
			t.Fatalf("discard %v = %d, want 400", bad, dResp.StatusCode)
		}
		_ = dResp.Body.Close()
	}
	rawOutside, err := os.ReadFile(outsideFile)
	if err != nil || string(rawOutside) != "keep me" {
		t.Fatalf("outside file must be untouched")
	}
	_ = os.Remove(filepath.Join(repo, "escape-link.txt"))

	dResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/discard", "tok", map[string]any{
		"paths": []string{"a.txt", "trash.txt", "staged-new.txt", "new.txt"},
	})
	if dResp.StatusCode != http.StatusOK {
		t.Fatalf("discard valid paths = %d", dResp.StatusCode)
	}
	_ = dResp.Body.Close()
	if got := runCmd(repo, "status", "--porcelain"); got != "" {
		t.Fatalf("expected clean repo after discard, got %q", got)
	}

	// 3. Unborn HEAD stage/diff/unstage.
	unborn := t.TempDir()
	runCmd(unborn, "init", "-b", "main")
	_ = os.WriteFile(filepath.Join(unborn, "first.txt"), []byte("hello unborn\n"), 0o644)
	uAdd := doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]string{"path": unborn})
	var uWS Workspace
	decodeJSON(t, uAdd, &uWS)

	stResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+uWS.ID+"/git/stage", "tok", map[string]any{"paths": []string{"first.txt"}})
	if stResp.StatusCode != http.StatusOK {
		t.Fatalf("unborn stage = %d", stResp.StatusCode)
	}
	_ = stResp.Body.Close()
	uDiffResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+uWS.ID+"/diff", "tok", nil)
	var uDiff struct {
		Files []DiffFile `json:"files"`
	}
	decodeJSON(t, uDiffResp, &uDiff)
	if len(uDiff.Files) != 1 || uDiff.Files[0].Path != "first.txt" || !uDiff.Files[0].Staged || uDiff.Files[0].IndexStatus != "A" || uDiff.Files[0].Patch == "" {
		t.Fatalf("unborn staged diff missing/invalid: %+v", uDiff.Files)
	}
	unResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+uWS.ID+"/git/unstage", "tok", map[string]any{"paths": []string{"first.txt"}})
	if unResp.StatusCode != http.StatusOK {
		t.Fatalf("unborn unstage = %d", unResp.StatusCode)
	}
	_ = unResp.Body.Close()

	// 4. Worktree merge: clean squash + deleteWorktree, and conflict auto-abort (409).
	wt1Resp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]string{"branch": "feat/clean"})
	if wt1Resp.StatusCode != http.StatusCreated {
		t.Fatalf("create wt1 = %d", wt1Resp.StatusCode)
	}
	var wt1 WorktreeLink
	decodeJSON(t, wt1Resp, &wt1)
	_ = os.WriteFile(filepath.Join(wt1.Path, "feature.txt"), []byte("clean feature\n"), 0o644)
	runCmd(wt1.Path, "add", "feature.txt")
	runCmd(wt1.Path, "commit", "-m", "add feature")

	mResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/merge", "tok", map[string]any{
		"worktreePath":   wt1.Path,
		"squash":         true,
		"deleteWorktree": true,
	})
	if mResp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(mResp.Body)
		_ = mResp.Body.Close()
		t.Fatalf("merge wt1 = %d: %s", mResp.StatusCode, string(raw))
	}
	var mOut struct {
		Merged       bool   `json:"merged"`
		SourceBranch string `json:"sourceBranch"`
		TargetBranch string `json:"targetBranch"`
	}
	decodeJSON(t, mResp, &mOut)
	if !mOut.Merged || mOut.SourceBranch != "feat/clean" || mOut.TargetBranch != "main" {
		t.Fatalf("unexpected merge response: %+v", mOut)
	}
	if _, err := os.Stat(filepath.Join(repo, "feature.txt")); err != nil {
		t.Fatalf("expected feature.txt merged into main: %v", err)
	}
	if _, err := os.Stat(wt1.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected wt1 removed after deleteWorktree, stat err=%v", err)
	}

	// Conflicting worktree merge -> 409 Conflict with auto-abort leaving parent clean.
	wt2Resp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]string{"branch": "feat/conflict"})
	var wt2 WorktreeLink
	decodeJSON(t, wt2Resp, &wt2)
	_ = os.WriteFile(filepath.Join(wt2.Path, "a.txt"), []byte("wt2 change\n"), 0o644)
	runCmd(wt2.Path, "add", "a.txt")
	runCmd(wt2.Path, "commit", "-m", "wt2 edit")

	_ = os.WriteFile(filepath.Join(repo, "a.txt"), []byte("main change\n"), 0o644)
	runCmd(repo, "add", "a.txt")
	runCmd(repo, "commit", "-m", "main edit")

	cResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/merge", "tok", map[string]any{
		"worktreePath": wt2.Path,
	})
	if cResp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 Conflict, got %d", cResp.StatusCode)
	}
	var cOut struct {
		Error     string   `json:"error"`
		Conflicts []string `json:"conflicts"`
	}
	decodeJSON(t, cResp, &cOut)
	if len(cOut.Conflicts) == 0 || cOut.Conflicts[0] != "a.txt" {
		t.Fatalf("expected a.txt in conflicts, got %+v", cOut)
	}
	if st := runCmd(repo, "status", "--porcelain", "--untracked-files=no"); st != "" {
		t.Fatalf("parent repo must have no tracked/staged changes after conflict auto-abort, got %q", st)
	}
	if _, err := os.Stat(filepath.Join(repo, ".git", "MERGE_HEAD")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("MERGE_HEAD must not exist after auto-abort")
	}

	// Flag injection rejected on merge and push.
	for _, bad := range []map[string]any{{"branch": "--exec=id"}, {"branch": "feat/conflict", "targetBranch": "-f"}} {
		bResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/merge", "tok", bad)
		if bResp.StatusCode != http.StatusBadRequest {
			t.Fatalf("merge flag injection %v = %d, want 400", bad, bResp.StatusCode)
		}
		_ = bResp.Body.Close()
	}

	// 5. Push to local bare remote + flag injection rejection.
	bare := t.TempDir()
	runCmd(bare, "init", "--bare")
	runCmd(repo, "remote", "add", "origin", bare)

	for _, bad := range []map[string]any{{"remote": "--upload-pack=id"}, {"branch": "--force"}} {
		pResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/push", "tok", bad)
		if pResp.StatusCode != http.StatusBadRequest {
			t.Fatalf("push flag injection %v = %d, want 400", bad, pResp.StatusCode)
		}
		_ = pResp.Body.Close()
	}

	pResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/push", "tok", map[string]any{
		"remote":      "origin",
		"setUpstream": true,
	})
	if pResp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(pResp.Body)
		_ = pResp.Body.Close()
		t.Fatalf("push = %d: %s", pResp.StatusCode, string(raw))
	}
	var pOut struct {
		Remote string `json:"remote"`
		Branch string `json:"branch"`
	}
	decodeJSON(t, pResp, &pOut)
	if pOut.Remote != "origin" || pOut.Branch != "main" {
		t.Fatalf("unexpected push response: %+v", pOut)
	}
	if runCmd(bare, "rev-parse", "refs/heads/main") != runCmd(repo, "rev-parse", "HEAD") {
		t.Fatalf("bare remote HEAD does not match workspace HEAD")
	}
}

// TestGitDiscardAndPushSecurityGuards guards that /git/discard never deletes .git metadata
// or ignored/non-HEAD paths, and /git/push rejects +branch (force-push) and :branch (delete) refspecs.
func TestGitDiscardAndPushSecurityGuards(t *testing.T) {
	_, ts := newTestServer(t, Options{Token: "tok"})
	repo := t.TempDir()
	runCmd := func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, string(out))
		}
		return strings.TrimSpace(string(out))
	}

	runCmd(repo, "init", "-b", "main")
	runCmd(repo, "config", "user.email", "test@example.com")
	runCmd(repo, "config", "user.name", "Test")
	if err := os.WriteFile(filepath.Join(repo, ".gitignore"), []byte("ignored.env\nignored-dir/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runCmd(repo, "add", ".gitignore", "a.txt")
	runCmd(repo, "commit", "-m", "initial")

	// Create ignored files/dirs that must never be deleted by /git/discard.
	if err := os.WriteFile(filepath.Join(repo, "ignored.env"), []byte("SECRET=1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repo, "ignored-dir"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "ignored-dir", "keep.txt"), []byte("keep\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	addResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]string{"path": repo})
	var ws Workspace
	decodeJSON(t, addResp, &ws)

	for _, bad := range [][]string{
		{".git"},
		{".git/HEAD"},
		{"sub/.git/config"},
		{"ignored.env"},
		{"ignored-dir"},
		{"does-not-exist.txt"},
	} {
		resp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/discard", "tok", map[string]any{"paths": bad})
		if resp.StatusCode != http.StatusBadRequest {
			raw, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			t.Fatalf("POST /git/discard %v = %d (%s), want 400", bad, resp.StatusCode, string(raw))
		}
		_ = resp.Body.Close()
	}
	for _, mustExist := range []string{
		filepath.Join(repo, ".git", "HEAD"),
		filepath.Join(repo, "ignored.env"),
		filepath.Join(repo, "ignored-dir", "keep.txt"),
	} {
		if _, err := os.Stat(mustExist); err != nil {
			t.Fatalf("expected %s to remain intact after rejected discard: %v", mustExist, err)
		}
	}

	// Set up a diverged bare remote and verify +main (force-push) and :main (delete) are rejected with 400.
	bare := t.TempDir()
	runCmd(bare, "init", "--bare", "-b", "main")
	runCmd(repo, "remote", "add", "origin", bare)
	runCmd(repo, "push", "-u", "origin", "main")

	clone2 := t.TempDir()
	runCmd(clone2, "clone", "-b", "main", bare, ".")
	runCmd(clone2, "config", "user.email", "test@example.com")
	runCmd(clone2, "config", "user.name", "Test")
	if err := os.WriteFile(filepath.Join(clone2, "a.txt"), []byte("remote-v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runCmd(clone2, "add", "a.txt")
	runCmd(clone2, "commit", "-m", "remote commit")
	runCmd(clone2, "push", "origin", "main")
	remoteHeadBefore := runCmd(bare, "rev-parse", "refs/heads/main")

	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("local-diverged\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runCmd(repo, "add", "a.txt")
	runCmd(repo, "commit", "-m", "local diverged")

	for _, badBranch := range []string{"+main", ":main", "main:main", "+refs/heads/main:refs/heads/main"} {
		resp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/push", "tok", map[string]any{
			"remote": "origin",
			"branch": badBranch,
		})
		if resp.StatusCode != http.StatusBadRequest {
			raw, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			t.Fatalf("POST /git/push branch=%q = %d (%s), want 400", badBranch, resp.StatusCode, string(raw))
		}
		_ = resp.Body.Close()
	}
	if remoteHeadAfter := runCmd(bare, "rev-parse", "refs/heads/main"); remoteHeadAfter != remoteHeadBefore {
		t.Fatalf("bare remote HEAD changed from %s to %s after rejected refspecs", remoteHeadBefore, remoteHeadAfter)
	}
}

func TestSessionChecksEndpointAndSnapshot(t *testing.T) {
	_, ts := newTestServer(t, Options{Token: "tok"})
	cwd := t.TempDir()

	createResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{"cwd": cwd})
	var created struct {
		ID     string                `json:"id"`
		Checks coding.ChecksSnapshot `json:"checks"`
	}
	decodeJSON(t, createResp, &created)
	if created.Checks.Diagnostics == nil {
		t.Fatalf("expected non-nil checks.diagnostics in session detail")
	}

	chkResp := doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+created.ID+"/checks", "tok", nil)
	if chkResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /checks = %d", chkResp.StatusCode)
	}
	raw, _ := io.ReadAll(chkResp.Body)
	_ = chkResp.Body.Close()
	if !strings.Contains(string(raw), `"diagnostics":[]`) {
		t.Fatalf("expected non-null diagnostics array, got %s", string(raw))
	}

	jobsResp := doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+created.ID+"/jobs", "tok", nil)
	if jobsResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /jobs = %d", jobsResp.StatusCode)
	}
	var jobsOut struct {
		Checks coding.ChecksSnapshot `json:"checks"`
	}
	decodeJSON(t, jobsResp, &jobsOut)
	if jobsOut.Checks.Diagnostics == nil {
		t.Fatalf("expected checks in GET /jobs response")
	}

	missingResp := doReq(t, http.MethodGet, ts.URL+"/api/sessions/missing-id/checks", "tok", nil)
	if missingResp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET missing /checks = %d, want 404", missingResp.StatusCode)
	}
	_ = missingResp.Body.Close()
}

func TestSessionHubReloadSessionsAndWSNotification(t *testing.T) {
	agentDir := filepath.Join(t.TempDir(), "agent")
	srv, ts := newTestServer(t, Options{AgentDir: agentDir, Token: "tok"})
	cwdA := t.TempDir()
	cwdB := t.TempDir()

	create := func(cwd string) string {
		t.Helper()
		resp := doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{"cwd": cwd})
		var out struct {
			ID string `json:"id"`
		}
		decodeJSON(t, resp, &out)
		return out.ID
	}
	idA := create(cwdA)
	_ = create(cwdB)

	// Create a read-only session in cwdA via external flock.
	svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{CWD: cwdA, AgentDir: agentDir})
	if err != nil {
		t.Fatal(err)
	}
	sm, err := coding.SessionManagerFor(svcs, coding.SessionStartOptions{})
	if err != nil {
		svcs.Close()
		t.Fatal(err)
	}
	if _, err := sm.AppendMessage(agent.AgentMessage{
		User: &agent.UserMessage{Role: agent.RoleUser, Content: ai.UserText("ro"), Timestamp: time.Now().UnixMilli()},
	}); err != nil {
		svcs.Close()
		t.Fatal(err)
	}
	roID, roPath := sm.ID(), sm.Path()
	svcs.Close()
	extLock := flock.New(LockPath(roPath))
	if ok, err := extLock.TryLock(); err != nil || !ok {
		t.Fatalf("external lock: %v", err)
	}
	defer func() { _ = extLock.Unlock() }()
	roResp := doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+roID, "tok", nil)
	_ = roResp.Body.Close()

	// Subscribe WS to session A and trigger scoped reload for cwdA.
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws/sessions/" + idA + "?token=tok&snapshot=0"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer func() { _ = conn.Close() }()

	summaryA := srv.hub.ReloadSessions(context.Background(), cwdA)
	if summaryA.Reloaded != 1 || summaryA.Skipped != 1 {
		t.Fatalf("scoped reload cwdA = %+v, want reloaded=1 skipped=1 (read-only)", summaryA)
	}

	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	var env struct {
		Type    string `json:"type"`
		Payload struct {
			Commands []extension.SlashCommandInfo `json:"commands"`
		} `json:"payload"`
	}
	var raw []byte
	for {
		_, raw, err = conn.ReadMessage()
		if err != nil {
			t.Fatalf("expected session_reloaded WS event: %v", err)
		}
		if err := json.Unmarshal(raw, &env); err != nil {
			t.Fatal(err)
		}
		if env.Type == "session_reloaded" {
			break
		}
	}
	if env.Payload.Commands == nil {
		t.Fatalf("unexpected WS event: %s", string(raw))
	}

	// Mark session A running and trigger global reload -> A and RO skipped, B reloaded.
	msA, _ := srv.hub.Get(idA)
	msA.mu.Lock()
	msA.running = true
	msA.mu.Unlock()
	summaryAll := srv.hub.ReloadSessions(context.Background(), "")
	msA.mu.Lock()
	msA.running = false
	msA.mu.Unlock()
	if summaryAll.Reloaded != 1 || summaryAll.Skipped != 2 {
		t.Fatalf("global reload = %+v, want reloaded=1 skipped=2", summaryAll)
	}
}

func TestUIPrefsRightPanelWidthPersistence(t *testing.T) {
	statePath := filepath.Join(t.TempDir(), "state.json")
	_, ts := newTestServer(t, Options{StatePath: statePath, Token: "tok"})

	resp := doReq(t, http.MethodPatch, ts.URL+"/api/settings", "tok", map[string]any{
		"prefs": map[string]any{"rightPanelWidth": 520},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH /api/settings = %d", resp.StatusCode)
	}
	var out struct {
		Prefs UIPrefs `json:"prefs"`
	}
	decodeJSON(t, resp, &out)
	if out.Prefs.RightPanelWidth != 520 {
		t.Fatalf("rightPanelWidth = %d, want 520", out.Prefs.RightPanelWidth)
	}

	// Partial update preserves rightPanelWidth and persists across reload.
	resp2 := doReq(t, http.MethodPatch, ts.URL+"/api/settings", "tok", map[string]any{
		"prefs": map[string]any{"fontSize": 15},
	})
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("second PATCH /api/settings = %d", resp2.StatusCode)
	}
	decodeJSON(t, resp2, &out)
	if out.Prefs.RightPanelWidth != 520 || out.Prefs.FontSize != 15 {
		t.Fatalf("unexpected prefs after partial patch: %+v", out.Prefs)
	}

	reloaded, err := NewStateStore(statePath)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.Snapshot().Prefs.RightPanelWidth != 520 {
		t.Fatalf("reloaded rightPanelWidth = %d, want 520", reloaded.Snapshot().Prefs.RightPanelWidth)
	}
}

// TestSessionChecksToggleAndSettingsSync guards live toggling of background compiler/linter checks
// via POST /api/sessions/{id}/checks, persistence to settings.json, inheritance on newly created
// sessions, and live propagation from PATCH /api/settings.
func TestSessionChecksToggleAndSettingsSync(t *testing.T) {
	t.Setenv("PI_CHECKS", "json")
	agentDir := filepath.Join(t.TempDir(), "agent")
	cwd := t.TempDir()
	_, ts := newTestServer(t, Options{AgentDir: agentDir, Token: "tok"})

	createResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]any{"cwd": cwd})
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/sessions = %d", createResp.StatusCode)
	}
	var created struct {
		ID            string                `json:"id"`
		ChecksEnabled bool                  `json:"checksEnabled"`
		Checks        coding.ChecksSnapshot `json:"checks"`
	}
	decodeJSON(t, createResp, &created)
	if !created.ChecksEnabled || !created.Checks.Enabled {
		t.Fatalf("expected checks initially enabled, got checksEnabled=%v snap=%+v", created.ChecksEnabled, created.Checks)
	}

	// Missing enabled field is rejected with 400.
	badResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+created.ID+"/checks", "tok", map[string]any{})
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("POST /checks missing enabled = %d, want 400", badResp.StatusCode)
	}
	_ = badResp.Body.Close()

	// Disable checks live on the session.
	offResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+created.ID+"/checks", "tok", map[string]any{"enabled": false})
	if offResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /checks off = %d", offResp.StatusCode)
	}
	var toggleOut struct {
		ChecksEnabled bool                  `json:"checksEnabled"`
		ChecksBusy    bool                  `json:"checksBusy"`
		Checks        coding.ChecksSnapshot `json:"checks"`
	}
	decodeJSON(t, offResp, &toggleOut)
	if toggleOut.ChecksEnabled || toggleOut.Checks.Enabled {
		t.Fatalf("expected checks disabled, got %+v", toggleOut)
	}

	// Verify new sessions inherit persisted checks.enabled=false from settings.json.
	create2Resp := doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]any{"cwd": cwd})
	if create2Resp.StatusCode != http.StatusCreated {
		t.Fatalf("second POST /api/sessions = %d", create2Resp.StatusCode)
	}
	var created2 struct {
		ID            string `json:"id"`
		ChecksEnabled bool   `json:"checksEnabled"`
	}
	decodeJSON(t, create2Resp, &created2)
	if created2.ChecksEnabled {
		t.Fatalf("expected second session to inherit checksEnabled=false")
	}

	// Re-enable checks live on session 1.
	onResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+created.ID+"/checks", "tok", map[string]any{"enabled": true})
	if onResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /checks on = %d", onResp.StatusCode)
	}
	decodeJSON(t, onResp, &toggleOut)
	if !toggleOut.ChecksEnabled || !toggleOut.Checks.Enabled {
		t.Fatalf("expected checks re-enabled, got %+v", toggleOut)
	}

	// PATCH /api/settings propagates checks.enabled=false live to open sessions.
	patchResp := doReq(t, http.MethodPatch, ts.URL+"/api/settings", "tok", map[string]any{
		"settings": map[string]any{"checks": map[string]any{"enabled": false}},
	})
	if patchResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH /api/settings = %d", patchResp.StatusCode)
	}
	_ = patchResp.Body.Close()

	checkResp := doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+created.ID+"/checks", "tok", nil)
	if checkResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /checks = %d", checkResp.StatusCode)
	}
	var snap coding.ChecksSnapshot
	decodeJSON(t, checkResp, &snap)
	if snap.Enabled {
		t.Fatalf("expected PATCH /api/settings to disable checks on active session, got %+v", snap)
	}
}

// TestWorkspaceFilesGitLogBranchesAndCheckout guards fuzzy workspace file listing,
// git log, branch listing, checkout/create validation, and bottom terminal UIPrefs persistence.
func TestWorkspaceFilesGitLogBranchesAndCheckout(t *testing.T) {
	repo := t.TempDir()
	runGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	runGit("init", "-b", "main")
	runGit("config", "user.email", "test@example.com")
	runGit("config", "user.name", "Test")
	if err := os.MkdirAll(filepath.Join(repo, "internal", "daemon"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "internal", "daemon", "git_stage.go"), []byte("package daemon\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("# demo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit("add", "README.md")
	runGit("commit", "-m", "initial commit")

	_, ts := newTestServer(t, Options{Token: "tok"})
	addResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]any{"path": repo, "name": "demo"})
	if addResp.StatusCode != http.StatusCreated {
		t.Fatalf("add workspace = %d", addResp.StatusCode)
	}
	var ws Workspace
	decodeJSON(t, addResp, &ws)

	// 1. Fuzzy file listing ranks basename matches first.
	filesResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+ws.ID+"/files?q=stage", "tok", nil)
	if filesResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /files = %d", filesResp.StatusCode)
	}
	var filesOut struct {
		Files []string `json:"files"`
	}
	decodeJSON(t, filesResp, &filesOut)
	if len(filesOut.Files) == 0 || filesOut.Files[0] != "internal/daemon/git_stage.go" {
		t.Fatalf("GET /files?q=stage = %+v, want internal/daemon/git_stage.go first", filesOut.Files)
	}

	// 2. Git log returns initial commit.
	logResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+ws.ID+"/git/log?limit=5", "tok", nil)
	if logResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /git/log = %d", logResp.StatusCode)
	}
	var logOut struct {
		Commits []GitCommitSummary `json:"commits"`
	}
	decodeJSON(t, logResp, &logOut)
	if len(logOut.Commits) == 0 || logOut.Commits[0].ShortHash == "" {
		t.Fatalf("expected at least 1 commit in git log, got %+v", logOut.Commits)
	}

	// 3. Git branches lists current branch; checkout rejects flag injection; checkout -b switches cleanly.
	brResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+ws.ID+"/git/branches", "tok", nil)
	if brResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /git/branches = %d", brResp.StatusCode)
	}
	var brOut struct {
		Current  string             `json:"current"`
		Branches []GitBranchSummary `json:"branches"`
	}
	decodeJSON(t, brResp, &brOut)
	if brOut.Current == "" || len(brOut.Branches) == 0 {
		t.Fatalf("unexpected branches response: %+v", brOut)
	}

	badCo := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/checkout", "tok", map[string]any{"branch": "--help"})
	if badCo.StatusCode != http.StatusBadRequest {
		t.Fatalf("checkout with leading dash = %d, want 400", badCo.StatusCode)
	}
	_ = badCo.Body.Close()

	coResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/checkout", "tok", map[string]any{"branch": "feat/polish", "create": true})
	if coResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /git/checkout create = %d", coResp.StatusCode)
	}
	var coOut struct {
		Branch string `json:"branch"`
	}
	decodeJSON(t, coResp, &coOut)
	if coOut.Branch != "feat/polish" {
		t.Fatalf("checkout branch = %q, want feat/polish", coOut.Branch)
	}

	// 4. Bottom terminal UIPrefs persist via PATCH /api/settings.
	prefResp := doReq(t, http.MethodPatch, ts.URL+"/api/settings", "tok", map[string]any{
		"prefs": map[string]any{"terminalOpen": true, "terminalHeight": 260},
	})
	if prefResp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH terminal prefs = %d", prefResp.StatusCode)
	}
	var prefOut struct {
		Prefs UIPrefs `json:"prefs"`
	}
	decodeJSON(t, prefResp, &prefOut)
	if prefOut.Prefs.TerminalOpen == nil || !*prefOut.Prefs.TerminalOpen || prefOut.Prefs.TerminalHeight != 260 {
		t.Fatalf("unexpected terminal prefs: %+v", prefOut.Prefs)
	}
}

func TestSettingsPatchCompactionLimitReloadsLiveSession(t *testing.T) {
	srv, ts := newTestServer(t, Options{Token: "tok"})
	cwd := t.TempDir()

	// Create an open live session before patching settings.
	createResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]any{"cwd": cwd})
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/sessions = %d", createResp.StatusCode)
	}
	var created struct {
		ID string `json:"id"`
	}
	decodeJSON(t, createResp, &created)
	ms, ok := srv.hub.Get(created.ID)
	if !ok {
		t.Fatalf("session %s missing from hub", created.ID)
	}
	sess, err := ms.waitHydrated(context.Background())
	if err != nil {
		t.Fatalf("waitHydrated: %v", err)
	}

	// Invalid maxContextTokens: 0 is rejected cleanly with 400.
	badResp := doReq(t, http.MethodPatch, ts.URL+"/api/settings?scope=global", "tok", map[string]any{
		"settings": map[string]any{
			"compaction": map[string]any{"maxContextTokens": 0},
		},
	})
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("PATCH maxContextTokens=0 status = %d, want 400", badResp.StatusCode)
	}
	_ = badResp.Body.Close()

	// Update compaction limit to 64,000 -> persisted and reloaded into live session immediately.
	resp := doReq(t, http.MethodPatch, ts.URL+"/api/settings?scope=global", "tok", map[string]any{
		"settings": map[string]any{
			"compaction": map[string]any{"maxContextTokens": 64000, "keepRecentTokens": 12000},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH maxContextTokens=64000 status = %d", resp.StatusCode)
	}
	_ = resp.Body.Close()

	gotMax, err := sess.SettingsManager().GetCompactionMaxContextTokens()
	if err != nil || gotMax != 64000 {
		t.Fatalf("live session GetCompactionMaxContextTokens() = %d, %v; want 64000", gotMax, err)
	}
	gotCfg, err := sess.SettingsManager().GetCompactionSettings()
	if err != nil || gotCfg.KeepRecentTokens != 12000 {
		t.Fatalf("live session KeepRecentTokens = %+v, %v; want 12000", gotCfg, err)
	}

	// Switch to "model window" (null maxContextTokens + explicit reserveTokens) -> live session resolves 0 (no cap).
	resp2 := doReq(t, http.MethodPatch, ts.URL+"/api/settings?scope=global", "tok", map[string]any{
		"settings": map[string]any{
			"compaction": map[string]any{"maxContextTokens": nil, "reserveTokens": 16384},
		},
	})
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("PATCH model-window status = %d", resp2.StatusCode)
	}
	_ = resp2.Body.Close()

	gotMax, err = sess.SettingsManager().GetCompactionMaxContextTokens()
	if err != nil || gotMax != 0 {
		t.Fatalf("live session after model-window patch = %d, %v; want 0", gotMax, err)
	}
}

func TestOriginValidationDeepMergeAndKeybindingsPreserve(t *testing.T) {
	// Origin validation must reject spoofed loopback prefixes.
	for _, allowed := range []string{
		"http://127.0.0.1:38421",
		"http://localhost:5173",
		"http://[::1]:5173",
		"https://localhost:8443",
	} {
		if !isAllowedOriginHeader(allowed) {
			t.Fatalf("isAllowedOriginHeader(%q) = false, want true", allowed)
		}
	}
	for _, blocked := range []string{
		"http://localhost.evil.com:80",
		"http://127.0.0.1.evil.com:5173",
		"ftp://localhost:21",
		"not a url://%",
	} {
		if isAllowedOriginHeader(blocked) {
			t.Fatalf("isAllowedOriginHeader(%q) = true, want false", blocked)
		}
	}

	// deepMergeMap must strip nested null markers even when dst[k] did not exist yet.
	dst := map[string]any{}
	deepMergeMap(dst, map[string]any{
		"compaction": map[string]any{
			"maxContextTokens": nil,
			"reserveTokens":    16384,
		},
	})
	comp, ok := dst["compaction"].(map[string]any)
	if !ok {
		t.Fatalf("expected compaction map, got %#v", dst)
	}
	if _, exists := comp["maxContextTokens"]; exists {
		t.Fatalf("expected nil maxContextTokens to be stripped, got %#v", comp)
	}
	if comp["reserveTokens"] != 16384 {
		t.Fatalf("expected reserveTokens=16384, got %#v", comp)
	}

	// PUT /api/keybindings must merge with existing file and preserve CLI keys.
	srv, ts := newTestServer(t, Options{Token: "tok"})
	kbPath := filepath.Join(srv.agentDir, "keybindings.json")
	if err := writeJSONObject(kbPath, map[string]any{
		"app.exit":      "ctrl+q",
		"tui.select.up": "up",
	}, 0o600); err != nil {
		t.Fatal(err)
	}

	resp := doReq(t, http.MethodPut, ts.URL+"/api/keybindings", "tok", map[string]any{
		"desktop.toggleSidebar": "ctrl+b",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/keybindings = %d, want 200", resp.StatusCode)
	}
	var putPayload struct {
		Saved       bool           `json:"saved"`
		Keybindings map[string]any `json:"keybindings"`
	}
	decodeJSON(t, resp, &putPayload)
	if !putPayload.Saved {
		t.Fatalf("expected saved=true, got %+v", putPayload)
	}
	if putPayload.Keybindings["app.exit"] != "ctrl+q" || putPayload.Keybindings["tui.select.up"] != "up" {
		t.Fatalf("CLI keybindings were not preserved: %+v", putPayload.Keybindings)
	}
	if putPayload.Keybindings["desktop.toggleSidebar"] != "ctrl+b" {
		t.Fatalf("desktop keybinding missing: %+v", putPayload.Keybindings)
	}
}

func TestWSPriorityChannelAndAutoApprove(t *testing.T) {
	// Priority events (ui_request) must never be dropped even when the streaming delta buffer is 100% full.
	ms := newManagedSession("s-prio", "", t.TempDir(), false)
	sub := ms.addSubscriber()
	defer ms.removeSubscriber(sub)

	for i := 0; i < 400; i++ {
		ms.broadcast("agent_event", map[string]any{"type": "message_update", "seq": i})
	}
	if len(sub.ch) != cap(sub.ch) {
		t.Fatalf("expected streaming channel to be full (%d), got %d", cap(sub.ch), len(sub.ch))
	}
	ms.broadcast("ui_request", UIRequest{ID: "req-1", Kind: "confirm", Title: "Allow bash?"})
	select {
	case raw := <-sub.priority:
		if !strings.Contains(string(raw), `"ui_request"`) || !strings.Contains(string(raw), `"req-1"`) {
			t.Fatalf("unexpected priority frame: %s", raw)
		}
	default:
		t.Fatalf("ui_request was dropped or not routed to priority channel")
	}

	// WebUIContext AutoApprove: resolves pending confirm dialogs immediately and short-circuits future ones.
	ui := NewWebUIContext(func(string, any) {})
	confirmDone := make(chan bool, 1)
	go func() {
		ok, err := ui.Confirm(context.Background(), "Run tool?", "bash", extension.ExtensionUIDialogOptions{})
		if err != nil {
			confirmDone <- false
			return
		}
		confirmDone <- ok
	}()

	// Wait until the dialog is registered as pending.
	deadline := time.Now().Add(2 * time.Second)
	for len(ui.Snapshot().Pending) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if len(ui.Snapshot().Pending) != 1 {
		t.Fatalf("expected 1 pending confirm dialog, got %d", len(ui.Snapshot().Pending))
	}

	ui.SetAutoApprove(true)
	select {
	case ok := <-confirmDone:
		if !ok {
			t.Fatalf("expected pending confirm dialog to be auto-approved")
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("pending confirm dialog did not resolve after SetAutoApprove(true)")
	}

	// Future Confirm calls resolve immediately without blocking.
	ok, err := ui.Confirm(context.Background(), "Another tool?", "edit", extension.ExtensionUIDialogOptions{})
	if err != nil || !ok {
		t.Fatalf("Confirm with AutoApprove=true = (%v, %v), want (true, nil)", ok, err)
	}
	if !ui.Snapshot().AutoApprove {
		t.Fatalf("expected UISnapshot.AutoApprove = true")
	}
}

func TestWorktreesListTreeCheckoutBranchesAndGuards(t *testing.T) {
	base := t.TempDir()
	agentDir := filepath.Join(base, ".micropi", "agent")
	statePath := filepath.Join(base, ".micropi", "app", "state.json")
	repo := initTestGitRepo(t, true)
	unbornRepo := initTestGitRepo(t, false)

	srv, ts := newTestServer(t, Options{AgentDir: agentDir, StatePath: statePath, Token: "tok"})

	// Register unborn and normal workspaces.
	var wsUnborn Workspace
	decodeJSON(t, doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]string{"path": unbornRepo}), &wsUnborn)

	var ws Workspace
	decodeJSON(t, doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]string{"path": repo}), &ws)

	// Unborn repo worktree creation must return 400.
	unbornWT := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+wsUnborn.ID+"/worktrees", "tok", map[string]string{"branch": "feat/nope"})
	if unbornWT.StatusCode != http.StatusBadRequest {
		t.Fatalf("POST worktree on unborn repo = %d, want 400", unbornWT.StatusCode)
	}
	_ = unbornWT.Body.Close()

	// Invalid branch / baseBranch ref rejected with 400.
	for _, body := range []map[string]string{
		{"branch": "--flag"},
		{"branch": "feat/ok", "baseBranch": "bad..ref"},
	} {
		badRef := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", body)
		if badRef.StatusCode != http.StatusBadRequest {
			t.Fatalf("POST worktree invalid ref %v = %d, want 400", body, badRef.StatusCode)
		}
		_ = badRef.Body.Close()
	}

	// Create outside-repo worktree.
	wtResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]string{"branch": "feat/outside-api"})
	if wtResp.StatusCode != http.StatusCreated {
		raw, _ := io.ReadAll(wtResp.Body)
		_ = wtResp.Body.Close()
		t.Fatalf("POST worktree = %d: %s", wtResp.StatusCode, string(raw))
	}
	var wt WorktreeLink
	decodeJSON(t, wtResp, &wt)
	expectedRoot := filepath.Join(base, ".micropi", "app", "worktrees")
	if !isWithinRoot(expectedRoot, wt.Path) {
		t.Fatalf("expected outside-repo worktree under %s, got %s", expectedRoot, wt.Path)
	}
	if statusOut := runTestGit(t, repo, "status", "--porcelain"); statusOut != "" {
		t.Fatalf("expected main repo clean after outside-repo worktree creation, got %q", statusOut)
	}

	// Create legacy .wt worktree, external CLI worktree, and ephemeral subagent worktree.
	legacyWT := filepath.Join(repo, ".wt", "legacy")
	if err := os.MkdirAll(filepath.Dir(legacyWT), 0o755); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, repo, "worktree", "add", "-b", "feat/legacy", legacyWT)

	cliWT := filepath.Join(base, "cli-worktree")
	runTestGit(t, repo, "worktree", "add", "-b", "feat/cli", cliWT)
	cliLink := filepath.Join(base, "cli-worktree-symlink")
	if err := os.Symlink(cliWT, cliLink); err != nil {
		t.Fatal(err)
	}

	subWT := filepath.Join(base, "sub-wt")
	runTestGit(t, repo, "worktree", "add", "-b", "wt/sub-worker", subWT)

	// Main tree must exclude .wt and .git.
	treeResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+ws.ID+"/tree", "tok", nil)
	if treeResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /tree = %d", treeResp.StatusCode)
	}
	var treeOut struct {
		Entries []FileNode `json:"entries"`
	}
	decodeJSON(t, treeResp, &treeOut)
	for _, entry := range treeOut.Entries {
		if entry.Name == ".wt" || entry.Name == ".git" {
			t.Fatalf("expected %s excluded from workspace tree, got %+v", entry.Name, treeOut.Entries)
		}
	}

	// GET /api/workspaces?refresh=1 returns live-reconciled worktrees (excluding wt/sub-*) + tombstones.
	listResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces?refresh=1", "tok", nil)
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /workspaces?refresh=1 = %d", listResp.StatusCode)
	}
	var wsList struct {
		Workspaces         []Workspace         `json:"workspaces"`
		Worktrees          []WorktreeLink      `json:"worktrees"`
		WorktreeTombstones []WorktreeTombstone `json:"worktreeTombstones"`
	}
	decodeJSON(t, listResp, &wsList)
	if len(wsList.Worktrees) != 3 {
		t.Fatalf("expected 3 reconciled worktrees (outside, legacy, cli), got %d: %+v", len(wsList.Worktrees), wsList.Worktrees)
	}
	if wsList.WorktreeTombstones == nil || len(wsList.WorktreeTombstones) != 0 {
		t.Fatalf("expected empty non-nil tombstones, got %+v", wsList.WorktreeTombstones)
	}

	// resolveWorkspaceRoot accepts CLI worktree even via symlink path.
	cliTreeResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+ws.ID+"/tree?worktree="+url.QueryEscape(cliLink), "tok", nil)
	if cliTreeResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /tree?worktree=cliLink = %d, want 200", cliTreeResp.StatusCode)
	}
	_ = cliTreeResp.Body.Close()

	// GET /git/branches populates checkedOutWorktree for branches checked out elsewhere.
	brResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+ws.ID+"/git/branches", "tok", nil)
	var brOut struct {
		Current  string             `json:"current"`
		Branches []GitBranchSummary `json:"branches"`
	}
	decodeJSON(t, brResp, &brOut)
	checkedMap := map[string]string{}
	for _, b := range brOut.Branches {
		checkedMap[b.Name] = b.CheckedOutWorktree
	}
	if checkedMap["main"] != "" {
		t.Fatalf("expected main checkedOutWorktree empty when inspecting main, got %q", checkedMap["main"])
	}
	if !pathsEqual(checkedMap["feat/cli"], cliWT) {
		t.Fatalf("expected feat/cli checkedOutWorktree=%q, got %q", cliWT, checkedMap["feat/cli"])
	}

	// Inspecting branches in worktree reports main as checked out in ws.Path.
	wtBrResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces/"+ws.ID+"/git/branches?worktree="+url.QueryEscape(cliWT), "tok", nil)
	var wtBrOut struct {
		Branches []GitBranchSummary `json:"branches"`
	}
	decodeJSON(t, wtBrResp, &wtBrOut)
	wtChecked := map[string]string{}
	for _, b := range wtBrOut.Branches {
		wtChecked[b.Name] = b.CheckedOutWorktree
	}
	if !pathsEqual(wtChecked["main"], ws.Path) || wtChecked["feat/cli"] != "" {
		t.Fatalf("unexpected worktree branch checkedOutWorktree map: %+v", wtChecked)
	}

	// Create session in worktree and session in main.
	var mainSess, wtSess struct {
		ID string `json:"id"`
	}
	decodeJSON(t, doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{"cwd": ws.Path}), &mainSess)
	decodeJSON(t, doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{"cwd": wt.Path}), &wtSess)

	// Mark main session running -> git checkout returns 409 session_running.
	msMain, _ := srv.hub.Get(mainSess.ID)
	msMain.mu.Lock()
	msMain.running = true
	msMain.mu.Unlock()

	coBlocked := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/checkout", "tok", map[string]any{"branch": "feat/new-co", "create": true})
	if coBlocked.StatusCode != http.StatusConflict {
		t.Fatalf("POST git/checkout while running = %d, want 409", coBlocked.StatusCode)
	}
	var coErr map[string]any
	decodeJSON(t, coBlocked, &coErr)
	if coErr["code"] != "session_running" {
		t.Fatalf("expected code=session_running, got %+v", coErr)
	}
	msMain.mu.Lock()
	msMain.running = false
	msMain.mu.Unlock()

	// Running session in worktree blocks DELETE /worktrees with 409 session_running.
	msWT, _ := srv.hub.Get(wtSess.ID)
	msWT.mu.Lock()
	msWT.running = true
	msWT.mu.Unlock()
	delRunning := doReq(t, http.MethodDelete, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]any{"path": wt.Path})
	if delRunning.StatusCode != http.StatusConflict {
		t.Fatalf("DELETE worktree while session running = %d, want 409", delRunning.StatusCode)
	}
	var delRunErr map[string]any
	decodeJSON(t, delRunning, &delRunErr)
	if delRunErr["code"] != "session_running" {
		t.Fatalf("expected code=session_running, got %+v", delRunErr)
	}
	msWT.mu.Lock()
	msWT.running = false
	msWT.mu.Unlock()

	// Dirty worktree without force returns 409 worktree_dirty + dirtyCount.
	if err := os.WriteFile(filepath.Join(wt.Path, "dirty.txt"), []byte("uncommitted"), 0o644); err != nil {
		t.Fatal(err)
	}
	delDirty := doReq(t, http.MethodDelete, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]any{"path": wt.Path})
	if delDirty.StatusCode != http.StatusConflict {
		t.Fatalf("DELETE dirty worktree = %d, want 409", delDirty.StatusCode)
	}
	var dirtyOut map[string]any
	decodeJSON(t, delDirty, &dirtyOut)
	if dirtyOut["code"] != "worktree_dirty" || int(dirtyOut["dirtyCount"].(float64)) != 1 {
		t.Fatalf("expected worktree_dirty with dirtyCount=1, got %+v", dirtyOut)
	}

	// Force delete + deleteBranch closes live session, archives ID, deletes branch, records tombstone.
	delForce := doReq(t, http.MethodDelete, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]any{
		"path":         wt.Path,
		"force":        true,
		"deleteBranch": true,
	})
	if delForce.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(delForce.Body)
		_ = delForce.Body.Close()
		t.Fatalf("DELETE force worktree = %d: %s", delForce.StatusCode, string(raw))
	}
	var delRes struct {
		Removed            bool     `json:"removed"`
		ArchivedSessionIDs []string `json:"archivedSessionIds"`
		BranchDeleted      bool     `json:"branchDeleted"`
	}
	decodeJSON(t, delForce, &delRes)
	if !delRes.Removed || !delRes.BranchDeleted || len(delRes.ArchivedSessionIDs) != 1 || delRes.ArchivedSessionIDs[0] != wtSess.ID {
		t.Fatalf("unexpected force delete response: %+v", delRes)
	}
	if _, stillOpen := srv.hub.Get(wtSess.ID); stillOpen {
		t.Fatalf("expected session %s closed in hub after worktree removal", wtSess.ID)
	}
	_, archivedFlags := srv.state.SessionFlags()
	if !archivedFlags[wtSess.ID] {
		t.Fatalf("expected session %s marked archived in state", wtSess.ID)
	}

	// Tombstone appears in GET /api/workspaces.
	afterListResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces?refresh=1", "tok", nil)
	decodeJSON(t, afterListResp, &wsList)
	if len(wsList.WorktreeTombstones) != 1 || wsList.WorktreeTombstones[0].Branch != "feat/outside-api" {
		t.Fatalf("expected tombstone for feat/outside-api, got %+v", wsList.WorktreeTombstones)
	}

	// Prunable worktree (deleted manually on disk) can still be removed via git worktree prune.
	if err := os.RemoveAll(legacyWT); err != nil {
		t.Fatal(err)
	}
	delPrunable := doReq(t, http.MethodDelete, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]any{"path": legacyWT})
	if delPrunable.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(delPrunable.Body)
		_ = delPrunable.Body.Close()
		t.Fatalf("DELETE prunable worktree = %d: %s", delPrunable.StatusCode, string(raw))
	}
	_ = delPrunable.Body.Close()
}

func TestWorkspaceGitMergeGuardsLiveBranchAndErrors(t *testing.T) {
	base := t.TempDir()
	agentDir := filepath.Join(base, ".micropi", "agent")
	statePath := filepath.Join(base, ".micropi", "app", "state.json")
	repo := initTestGitRepo(t, true)

	srv, ts := newTestServer(t, Options{AgentDir: agentDir, StatePath: statePath, Token: "tok"})
	var ws Workspace
	decodeJSON(t, doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]string{"path": repo}), &ws)

	// Create worktree on feat/orig, then switch inside it to feat/live-renamed with a new commit.
	var wt WorktreeLink
	decodeJSON(t, doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]string{"branch": "feat/orig"}), &wt)
	runTestGit(t, wt.Path, "checkout", "-b", "feat/live-renamed")
	if err := os.WriteFile(filepath.Join(wt.Path, "feature.txt"), []byte("from live branch\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, wt.Path, "add", "feature.txt")
	runTestGit(t, wt.Path, "commit", "-m", "add feature")

	// Detached HEAD worktree merge must be rejected with 400.
	runTestGit(t, wt.Path, "checkout", "--detach", "HEAD")
	detachedMerge := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/merge", "tok", map[string]any{"worktreePath": wt.Path})
	if detachedMerge.StatusCode != http.StatusBadRequest {
		t.Fatalf("merge detached HEAD = %d, want 400", detachedMerge.StatusCode)
	}
	_ = detachedMerge.Body.Close()
	runTestGit(t, wt.Path, "checkout", "feat/live-renamed")

	// Create session in Main and a persisted session in Worktree to test streaming guards & auto-archive.
	var mainSess, wtSess struct {
		ID string `json:"id"`
	}
	decodeJSON(t, doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{"cwd": ws.Path}), &mainSess)
	wtSvcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{CWD: wt.Path, AgentDir: agentDir})
	if err != nil {
		t.Fatal(err)
	}
	wtSM, err := coding.SessionManagerFor(wtSvcs, coding.SessionStartOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := wtSM.AppendMessage(agent.AgentMessage{
		User: &agent.UserMessage{Role: agent.RoleUser, Content: ai.UserText("wt persisted msg"), Timestamp: time.Now().UnixMilli()},
	}); err != nil {
		t.Fatal(err)
	}
	wtSess.ID = wtSM.ID()
	wtSvcs.Close()
	_ = doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+wtSess.ID, "tok", nil).Body.Close()

	msMain, _ := srv.hub.Get(mainSess.ID)
	msMain.mu.Lock()
	msMain.running = true
	msMain.mu.Unlock()
	mergeMainRunning := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/merge", "tok", map[string]any{"worktreePath": wt.Path})
	if mergeMainRunning.StatusCode != http.StatusConflict {
		t.Fatalf("merge while main running = %d, want 409", mergeMainRunning.StatusCode)
	}
	var errPayload map[string]any
	decodeJSON(t, mergeMainRunning, &errPayload)
	if errPayload["code"] != "session_running" {
		t.Fatalf("expected session_running, got %+v", errPayload)
	}
	msMain.mu.Lock()
	msMain.running = false
	msMain.mu.Unlock()

	msWT, _ := srv.hub.Get(wtSess.ID)
	msWT.mu.Lock()
	msWT.running = true
	msWT.mu.Unlock()
	mergeWTRunning := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/merge", "tok", map[string]any{
		"worktreePath":   wt.Path,
		"deleteWorktree": true,
	})
	if mergeWTRunning.StatusCode != http.StatusConflict {
		t.Fatalf("merge+delete while wt running = %d, want 409", mergeWTRunning.StatusCode)
	}
	decodeJSON(t, mergeWTRunning, &errPayload)
	if errPayload["code"] != "session_running" {
		t.Fatalf("expected session_running, got %+v", errPayload)
	}
	msWT.mu.Lock()
	msWT.running = false
	msWT.mu.Unlock()

	// Dirty worktree with deleteWorktree=true & forceDelete=false -> 409 worktree_dirty.
	if err := os.WriteFile(filepath.Join(wt.Path, "temp.txt"), []byte("dirty\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mergeDirty := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/merge", "tok", map[string]any{
		"worktreePath":   wt.Path,
		"deleteWorktree": true,
	})
	if mergeDirty.StatusCode != http.StatusConflict {
		t.Fatalf("merge+delete dirty wt = %d, want 409", mergeDirty.StatusCode)
	}
	decodeJSON(t, mergeDirty, &errPayload)
	if errPayload["code"] != "worktree_dirty" || int(errPayload["dirtyCount"].(float64)) != 1 {
		t.Fatalf("expected worktree_dirty with dirtyCount=1, got %+v", errPayload)
	}
	_ = os.Remove(filepath.Join(wt.Path, "temp.txt"))

	// Merge conflict -> 409 with code: "merge_conflict".
	var conflictWT WorktreeLink
	decodeJSON(t, doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]string{"branch": "feat/conflict"}), &conflictWT)
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("main side\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, repo, "add", "README.md")
	runTestGit(t, repo, "commit", "-m", "main edit")
	if err := os.WriteFile(filepath.Join(conflictWT.Path, "README.md"), []byte("wt side\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, conflictWT.Path, "add", "README.md")
	runTestGit(t, conflictWT.Path, "commit", "-m", "wt edit")

	confResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/merge", "tok", map[string]any{"worktreePath": conflictWT.Path})
	if confResp.StatusCode != http.StatusConflict {
		t.Fatalf("conflicting merge = %d, want 409", confResp.StatusCode)
	}
	var confOut struct {
		Code      string   `json:"code"`
		Conflicts []string `json:"conflicts"`
	}
	decodeJSON(t, confResp, &confOut)
	if confOut.Code != "merge_conflict" || len(confOut.Conflicts) == 0 || confOut.Conflicts[0] != "README.md" {
		t.Fatalf("unexpected conflict response: %+v", confOut)
	}

	// Non-swallowed delete error when worktree is locked (without forceDelete): merge succeeds, worktreeDeleted=false.
	runTestGit(t, repo, "worktree", "lock", wt.Path)
	lockedMerge := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/merge", "tok", map[string]any{
		"worktreePath":   wt.Path,
		"branch":         "feat/orig", // stale branch name; handler must resolve live feat/live-renamed
		"deleteWorktree": true,
		"deleteBranch":   true,
	})
	if lockedMerge.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(lockedMerge.Body)
		_ = lockedMerge.Body.Close()
		t.Fatalf("locked merge = %d: %s", lockedMerge.StatusCode, string(raw))
	}
	var lockedOut struct {
		Merged              bool     `json:"merged"`
		SourceBranch        string   `json:"sourceBranch"`
		WorktreeDeleted     bool     `json:"worktreeDeleted"`
		WorktreeRemoveError string   `json:"worktreeRemoveError"`
		ArchivedSessionIDs  []string `json:"archivedSessionIds"`
		BranchDeleted       bool     `json:"branchDeleted"`
	}
	decodeJSON(t, lockedMerge, &lockedOut)
	if !lockedOut.Merged || lockedOut.SourceBranch != "feat/live-renamed" || lockedOut.WorktreeDeleted || lockedOut.WorktreeRemoveError == "" || lockedOut.BranchDeleted {
		t.Fatalf("expected non-swallowed worktreeRemoveError on locked wt, got %+v", lockedOut)
	}
	if len(srv.state.Snapshot().WorktreeTombstones) != 0 {
		t.Fatalf("expected no tombstone when worktree removal failed")
	}

	// Now unlock + merge (already merged -> fast-forward/noop) with deleteWorktree & deleteBranch.
	runTestGit(t, repo, "worktree", "unlock", wt.Path)
	okMerge := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/merge", "tok", map[string]any{
		"worktreePath":   wt.Path,
		"deleteWorktree": true,
		"deleteBranch":   true,
	})
	if okMerge.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(okMerge.Body)
		_ = okMerge.Body.Close()
		t.Fatalf("merge+delete = %d: %s", okMerge.StatusCode, string(raw))
	}
	var okOut struct {
		Merged             bool     `json:"merged"`
		SourceBranch       string   `json:"sourceBranch"`
		WorktreeDeleted    bool     `json:"worktreeDeleted"`
		ArchivedSessionIDs []string `json:"archivedSessionIds"`
		BranchDeleted      bool     `json:"branchDeleted"`
	}
	decodeJSON(t, okMerge, &okOut)
	if !okOut.Merged || okOut.SourceBranch != "feat/live-renamed" || !okOut.WorktreeDeleted || !okOut.BranchDeleted || len(okOut.ArchivedSessionIDs) != 1 || okOut.ArchivedSessionIDs[0] != wtSess.ID {
		t.Fatalf("unexpected successful merge+delete response: %+v", okOut)
	}
}

func TestSessionCWDMissingVsCLILocked(t *testing.T) {
	base := t.TempDir()
	agentDir := filepath.Join(base, "agent")

	// 1. Create a persisted session whose CWD will be deleted.
	missingDir := filepath.Join(base, "deleted-wt")
	if err := os.MkdirAll(missingDir, 0o755); err != nil {
		t.Fatal(err)
	}
	svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{
		CWD:      missingDir,
		AgentDir: agentDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	sm, err := coding.SessionManagerFor(svcs, coding.SessionStartOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := sm.AppendSessionInfo("Old WT Session"); err != nil {
		t.Fatal(err)
	}
	if _, err := sm.AppendMessage(agent.AgentMessage{
		User: &agent.UserMessage{Role: agent.RoleUser, Content: ai.UserText("hello before delete"), Timestamp: time.Now().UnixMilli()},
	}); err != nil {
		t.Fatal(err)
	}
	missingSessID := sm.ID()
	svcs.Close()

	// 2. Create a CLI-locked session in an existing directory.
	existingDir := filepath.Join(base, "existing-wt")
	if err := os.MkdirAll(existingDir, 0o755); err != nil {
		t.Fatal(err)
	}
	svcs2, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{
		CWD:      existingDir,
		AgentDir: agentDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	sm2, err := coding.SessionManagerFor(svcs2, coding.SessionStartOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := sm2.AppendMessage(agent.AgentMessage{
		User: &agent.UserMessage{Role: agent.RoleUser, Content: ai.UserText("cli active"), Timestamp: time.Now().UnixMilli()},
	}); err != nil {
		t.Fatal(err)
	}
	cliSessID, cliSessPath := sm2.ID(), sm2.Path()
	svcs2.Close()

	extLock := flock.New(LockPath(cliSessPath))
	if locked, err := extLock.TryLock(); err != nil || !locked {
		t.Fatalf("external lock failed: %v %v", locked, err)
	}
	defer func() { _ = extLock.Unlock() }()

	_, ts := newTestServer(t, Options{AgentDir: agentDir, Token: "tok"})

	// Delete missingDir after server starts; also create an unflushed session whose dir gets deleted.
	ephemeralDir := filepath.Join(base, "ephemeral-wt")
	if err := os.MkdirAll(ephemeralDir, 0o755); err != nil {
		t.Fatal(err)
	}
	var ephResp struct {
		ID string `json:"id"`
	}
	decodeJSON(t, doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{"cwd": ephemeralDir}), &ephResp)

	if err := os.RemoveAll(missingDir); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(ephemeralDir); err != nil {
		t.Fatal(err)
	}

	// Open CLI-locked session so it is active in hub.
	var cliDetail map[string]any
	decodeJSON(t, doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+cliSessID, "tok", nil), &cliDetail)
	if cliDetail["readOnly"] != true || cliDetail["cwdMissing"] != false || cliDetail["readOnlyReason"] != "cli_locked" {
		t.Fatalf("unexpected CLI-locked detail: %+v", cliDetail)
	}

	// Open missing-CWD session -> readOnly=true, cwdMissing=true, readOnlyReason="cwd_missing".
	var missingDetail map[string]any
	decodeJSON(t, doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+missingSessID, "tok", nil), &missingDetail)
	if missingDetail["readOnly"] != true || missingDetail["cwdMissing"] != true || missingDetail["readOnlyReason"] != "cwd_missing" {
		t.Fatalf("unexpected missing-CWD detail: %+v", missingDetail)
	}

	// GET /api/sessions marks persisted missing-dir, unflushed missing-dir, and CLI-locked accurately.
	var listPayload struct {
		Sessions []SessionSummary `json:"sessions"`
	}
	decodeJSON(t, doReq(t, http.MethodGet, ts.URL+"/api/sessions", "tok", nil), &listPayload)
	byID := map[string]SessionSummary{}
	for _, s := range listPayload.Sessions {
		byID[s.ID] = s
	}
	if !byID[missingSessID].CWDMissing || !byID[missingSessID].ReadOnly || byID[missingSessID].ReadOnlyReason != "cwd_missing" {
		t.Fatalf("unexpected summary for missingSessID: %+v", byID[missingSessID])
	}
	if !byID[ephResp.ID].CWDMissing || !byID[ephResp.ID].ReadOnly || byID[ephResp.ID].ReadOnlyReason != "cwd_missing" {
		t.Fatalf("unexpected summary for unflushed ephResp: %+v", byID[ephResp.ID])
	}
	if byID[cliSessID].CWDMissing || !byID[cliSessID].ReadOnly || byID[cliSessID].ReadOnlyReason != "cli_locked" {
		t.Fatalf("unexpected summary for cliSessID: %+v", byID[cliSessID])
	}

	// Takeover on cwdMissing must return 400.
	tkResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+missingSessID+"/takeover", "tok", nil)
	if tkResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("takeover on cwdMissing = %d, want 400", tkResp.StatusCode)
	}
	_ = tkResp.Body.Close()

	// Prompt on cwdMissing returns 423 code="cwd_missing"; prompt on cli_locked returns 423 code="cli_locked".
	pMissing := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+missingSessID+"/prompt", "tok", map[string]string{"prompt": "hi"})
	if pMissing.StatusCode != http.StatusLocked {
		t.Fatalf("prompt on cwdMissing = %d, want 423", pMissing.StatusCode)
	}
	var pErr map[string]any
	decodeJSON(t, pMissing, &pErr)
	if pErr["code"] != "cwd_missing" {
		t.Fatalf("expected code=cwd_missing, got %+v", pErr)
	}

	pCLI := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+cliSessID+"/prompt", "tok", map[string]string{"prompt": "hi"})
	if pCLI.StatusCode != http.StatusLocked {
		t.Fatalf("prompt on cli_locked = %d, want 423", pCLI.StatusCode)
	}
	decodeJSON(t, pCLI, &pErr)
	if pErr["code"] != "cli_locked" {
		t.Fatalf("expected code=cli_locked, got %+v", pErr)
	}

	// Rename is blocked on cli_locked (423) but allowed on cwdMissing (200).
	renCLI := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+cliSessID+"/rename", "tok", map[string]string{"name": "nope"})
	if renCLI.StatusCode != http.StatusLocked {
		t.Fatalf("rename cli_locked = %d, want 423", renCLI.StatusCode)
	}
	_ = renCLI.Body.Close()

	renMissing := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+missingSessID+"/rename", "tok", map[string]string{"name": "Renamed After Delete"})
	if renMissing.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(renMissing.Body)
		_ = renMissing.Body.Close()
		t.Fatalf("rename cwdMissing = %d: %s", renMissing.StatusCode, string(raw))
	}
	var renOut map[string]string
	decodeJSON(t, renMissing, &renOut)
	if renOut["name"] != "Renamed After Delete" {
		t.Fatalf("unexpected rename output: %+v", renOut)
	}
}

func TestSessionForkEndpoint(t *testing.T) {
	base := t.TempDir()
	agentDir := filepath.Join(base, ".micropi", "agent")
	statePath := filepath.Join(base, ".micropi", "app", "state.json")
	if err := os.MkdirAll(agentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agentDir, "auth.json"), []byte(`{"anthropic":{"type":"api_key","key":"sk-ant-test-key"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	repo := initTestGitRepo(t, true)

	srv, ts := newTestServer(t, Options{AgentDir: agentDir, StatePath: statePath, Token: "tok"})
	var ws Workspace
	decodeJSON(t, doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]string{"path": repo}), &ws)

	// Helper to pick an available reasoning model from catalog.
	var catalog struct {
		Models []struct {
			Provider  string `json:"provider"`
			ID        string `json:"id"`
			Available bool   `json:"available"`
			Reasoning bool   `json:"reasoning"`
		} `json:"models"`
	}
	decodeJSON(t, doReq(t, http.MethodGet, ts.URL+"/api/models", "tok", nil), &catalog)
	var pickedProvider, pickedID string
	for _, m := range catalog.Models {
		if m.Available && m.Reasoning {
			pickedProvider, pickedID = m.Provider, m.ID
			break
		}
	}

	// 1. Create persisted source session in Main with messages and name.
	svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{CWD: repo, AgentDir: agentDir})
	if err != nil {
		t.Fatal(err)
	}
	sm, err := coding.SessionManagerFor(svcs, coding.SessionStartOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := sm.AppendSessionInfo("Auth Flow"); err != nil {
		t.Fatal(err)
	}
	uID, err := sm.AppendMessage(agent.AgentMessage{
		User: &agent.UserMessage{Role: agent.RoleUser, Content: ai.UserText("kept question"), Timestamp: time.Now().UnixMilli()},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Create an abandoned sibling branch before adding the kept assistant answer.
	if _, err := sm.AppendMessage(agent.AgentMessage{
		Assistant: &agent.AssistantMessage{Role: agent.RoleAssistant, Content: []ai.AssistantContentBlock{ai.TextContent{Text: "abandoned answer"}}, StopReason: ai.StopReasonStop, Timestamp: time.Now().UnixMilli()},
	}); err != nil {
		t.Fatal(err)
	}
	if err := sm.Branch(uID); err != nil {
		t.Fatal(err)
	}
	if _, err := sm.AppendMessage(agent.AgentMessage{
		Assistant: &agent.AssistantMessage{Role: agent.RoleAssistant, Content: []ai.AssistantContentBlock{ai.TextContent{Text: "kept answer"}}, StopReason: ai.StopReasonStop, Timestamp: time.Now().UnixMilli()},
	}); err != nil {
		t.Fatal(err)
	}
	srcID := sm.ID()
	svcs.Close()

	// Wait for background hydration after opening source session.
	openResp := doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+srcID, "tok", nil)
	if openResp.StatusCode != http.StatusOK {
		t.Fatalf("GET source session = %d", openResp.StatusCode)
	}
	_ = openResp.Body.Close()
	srcMS, _ := srv.hub.Get(srcID)
	if _, err := srcMS.waitHydrated(context.Background()); err != nil {
		t.Fatalf("waitHydrated: %v", err)
	}

	// Validation rejections: "move", unknown mode, neither/both targets, copy without createWorktree.
	for _, bad := range []map[string]any{
		{"createWorktree": map[string]any{"workspaceId": ws.ID, "branch": "feat/x"}, "uncommittedMode": "move"},
		{"createWorktree": map[string]any{"workspaceId": ws.ID, "branch": "feat/x"}, "uncommittedMode": "bogus"},
		{"uncommittedMode": "clean"},
		{"cwd": repo, "createWorktree": map[string]any{"workspaceId": ws.ID, "branch": "feat/x"}},
		{"cwd": repo, "uncommittedMode": "copy"},
	} {
		r := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+srcID+"/fork", "tok", bad)
		if r.StatusCode != http.StatusBadRequest {
			raw, _ := io.ReadAll(r.Body)
			_ = r.Body.Close()
			t.Fatalf("expected 400 for %v, got %d: %s", bad, r.StatusCode, string(raw))
		}
		_ = r.Body.Close()
	}

	// Running session returns 409 session_running.
	srcMS.mu.Lock()
	srcMS.running = true
	srcMS.mu.Unlock()
	runFork := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+srcID+"/fork", "tok", map[string]any{
		"createWorktree": map[string]any{"workspaceId": ws.ID, "branch": "feat/blocked"},
	})
	if runFork.StatusCode != http.StatusConflict {
		t.Fatalf("fork while running = %d, want 409", runFork.StatusCode)
	}
	var runErr map[string]any
	decodeJSON(t, runFork, &runErr)
	if runErr["code"] != "session_running" {
		t.Fatalf("expected session_running, got %+v", runErr)
	}
	srcMS.mu.Lock()
	srcMS.running = false
	srcMS.mu.Unlock()

	// Make uncommitted tracked + untracked edits in Main.
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("modified locally\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "scratch.txt"), []byte("untracked file\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 2. Clean fork into new worktree: active branch replayed (no abandoned branch), handoff appended, target clean.
	cleanResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+srcID+"/fork", "tok", map[string]any{
		"createWorktree":  map[string]any{"workspaceId": ws.ID, "branch": "feat/clean-fork"},
		"uncommittedMode": "clean",
	})
	if cleanResp.StatusCode != http.StatusCreated {
		raw, _ := io.ReadAll(cleanResp.Body)
		_ = cleanResp.Body.Close()
		t.Fatalf("clean fork = %d: %s", cleanResp.StatusCode, string(raw))
	}
	var cleanOut struct {
		Session  map[string]any `json:"session"`
		Worktree *WorktreeLink  `json:"worktree"`
	}
	decodeJSON(t, cleanResp, &cleanOut)
	if cleanOut.Worktree == nil || !pathsEqual(cleanOut.Session["cwd"].(string), cleanOut.Worktree.Path) {
		t.Fatalf("unexpected clean fork payload: %+v", cleanOut)
	}
	if cleanOut.Session["name"] != "Auth Flow (feat/clean-fork)" {
		t.Fatalf("expected forked session name %q, got %v", "Auth Flow (feat/clean-fork)", cleanOut.Session["name"])
	}
	if _, statErr := os.Stat(filepath.Join(cleanOut.Worktree.Path, "scratch.txt")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("clean fork should not copy untracked scratch.txt")
	}
	rawCleanMsgs, _ := json.Marshal(cleanOut.Session["messages"])
	cleanMsgsStr := string(rawCleanMsgs)
	if !strings.Contains(cleanMsgsStr, "kept answer") || strings.Contains(cleanMsgsStr, "abandoned answer") {
		t.Fatalf("expected only active branch replayed, got messages: %s", cleanMsgsStr)
	}
	if !strings.Contains(cleanMsgsStr, "worktree-fork-handoff") || !strings.Contains(cleanMsgsStr, "feat/clean-fork") {
		t.Fatalf("expected worktree-fork-handoff message in forked session: %s", cleanMsgsStr)
	}

	// 3. Copy fork into new worktree: preserves source edits and copies tracked + untracked into target.
	copyResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+srcID+"/fork", "tok", map[string]any{
		"createWorktree":  map[string]any{"workspaceId": ws.ID, "branch": "feat/copy-fork"},
		"uncommittedMode": "copy",
	})
	if copyResp.StatusCode != http.StatusCreated {
		raw, _ := io.ReadAll(copyResp.Body)
		_ = copyResp.Body.Close()
		t.Fatalf("copy fork = %d: %s", copyResp.StatusCode, string(raw))
	}
	var copyOut struct {
		Session  map[string]any `json:"session"`
		Worktree *WorktreeLink  `json:"worktree"`
	}
	decodeJSON(t, copyResp, &copyOut)
	gotReadme, err := os.ReadFile(filepath.Join(copyOut.Worktree.Path, "README.md"))
	if err != nil || string(gotReadme) != "modified locally\n" {
		t.Fatalf("copy fork README.md = %q (%v), want modified locally", string(gotReadme), err)
	}
	gotScratch, err := os.ReadFile(filepath.Join(copyOut.Worktree.Path, "scratch.txt"))
	if err != nil || string(gotScratch) != "untracked file\n" {
		t.Fatalf("copy fork scratch.txt = %q (%v), want untracked file", string(gotScratch), err)
	}
	// Source checkout remains untouched.
	srcScratch, err := os.ReadFile(filepath.Join(repo, "scratch.txt"))
	if err != nil || string(srcScratch) != "untracked file\n" {
		t.Fatalf("source scratch.txt was unexpectedly altered: %v", err)
	}

	// 4. Empty / unflushed session fork preserves model, thinkingLevel, and name.
	if pickedProvider != "" {
		var emptySess struct {
			ID string `json:"id"`
		}
		decodeJSON(t, doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{
			"cwd":           repo,
			"provider":      pickedProvider,
			"modelId":       pickedID,
			"thinkingLevel": "low",
		}), &emptySess)
		_ = doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+emptySess.ID+"/rename", "tok", map[string]string{"name": "Empty Draft"}).Body.Close()

		emptyFork := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+emptySess.ID+"/fork", "tok", map[string]any{
			"createWorktree": map[string]any{"workspaceId": ws.ID, "branch": "feat/empty-fork"},
		})
		if emptyFork.StatusCode != http.StatusCreated {
			raw, _ := io.ReadAll(emptyFork.Body)
			_ = emptyFork.Body.Close()
			t.Fatalf("empty fork = %d: %s", emptyFork.StatusCode, string(raw))
		}
		var emptyOut struct {
			Session struct {
				Name          string `json:"name"`
				ThinkingLevel string `json:"thinkingLevel"`
				Model         *struct {
					Provider string `json:"provider"`
					ID       string `json:"id"`
				} `json:"model"`
			} `json:"session"`
		}
		decodeJSON(t, emptyFork, &emptyOut)
		if emptyOut.Session.Name != "Empty Draft (feat/empty-fork)" || emptyOut.Session.ThinkingLevel != "low" || emptyOut.Session.Model == nil || emptyOut.Session.Model.ID != pickedID {
			t.Fatalf("empty fork did not preserve metadata: %+v", emptyOut.Session)
		}
	}

	// 5. Failed trailing turn skips worktree-fork-handoff notice.
	svcsFail, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{CWD: repo, AgentDir: agentDir})
	if err != nil {
		t.Fatal(err)
	}
	smFail, err := coding.SessionManagerFor(svcsFail, coding.SessionStartOptions{})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = smFail.AppendMessage(agent.AgentMessage{User: &agent.UserMessage{Role: agent.RoleUser, Content: ai.UserText("try this"), Timestamp: time.Now().UnixMilli()}})
	_, _ = smFail.AppendMessage(agent.AgentMessage{Assistant: &agent.AssistantMessage{Role: agent.RoleAssistant, StopReason: ai.StopReasonError, ErrorMessage: "boom", Timestamp: time.Now().UnixMilli()}})
	failID := smFail.ID()
	svcsFail.Close()

	_ = doReq(t, http.MethodGet, ts.URL+"/api/sessions/"+failID, "tok", nil).Body.Close()
	failMS, _ := srv.hub.Get(failID)
	_, _ = failMS.waitHydrated(context.Background())

	failFork := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+failID+"/fork", "tok", map[string]any{
		"createWorktree": map[string]any{"workspaceId": ws.ID, "branch": "feat/fail-fork"},
	})
	if failFork.StatusCode != http.StatusCreated {
		t.Fatalf("fail-turn fork = %d, want 201", failFork.StatusCode)
	}
	var failOut struct {
		Session map[string]any `json:"session"`
	}
	decodeJSON(t, failFork, &failOut)
	rawFailMsgs, _ := json.Marshal(failOut.Session["messages"])
	if strings.Contains(string(rawFailMsgs), "worktree-fork-handoff") {
		t.Fatalf("expected no worktree-fork-handoff after failed trailing turn, got %s", string(rawFailMsgs))
	}

	// 6. Legacy v1 session JSONL fork migrates cleanly via coding.LoadSessionFile.
	sessSubDir := filepath.Dir(failMS.path)
	v1Path := filepath.Join(sessSubDir, "2025-01-01T00-00-00-000Z_legacy-v1-id.jsonl")
	v1Content := strings.Join([]string{
		`{"type":"session","id":"legacy-v1-id","timestamp":"2025-01-01T00:00:00.000Z","cwd":` + string(mustJSONBytes(t, repo)) + `}`,
		`{"type":"message","timestamp":"2025-01-01T00:00:01.000Z","message":{"role":"user","content":"v1 prompt","timestamp":1735689601000}}`,
		`{"type":"message","timestamp":"2025-01-01T00:00:02.000Z","message":{"role":"assistant","content":[{"type":"text","text":"v1 reply"}],"stopReason":"stop","timestamp":1735689602000}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(v1Path, []byte(v1Content), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = doReq(t, http.MethodGet, ts.URL+"/api/sessions/legacy-v1-id", "tok", nil).Body.Close()
	v1MS, _ := srv.hub.Get("legacy-v1-id")
	_, _ = v1MS.waitHydrated(context.Background())
	v1Fork := doReq(t, http.MethodPost, ts.URL+"/api/sessions/legacy-v1-id/fork", "tok", map[string]any{
		"createWorktree": map[string]any{"workspaceId": ws.ID, "branch": "feat/v1-fork"},
	})
	if v1Fork.StatusCode != http.StatusCreated {
		raw, _ := io.ReadAll(v1Fork.Body)
		_ = v1Fork.Body.Close()
		t.Fatalf("v1 fork = %d: %s", v1Fork.StatusCode, string(raw))
	}
	var v1Out struct {
		Session map[string]any `json:"session"`
	}
	decodeJSON(t, v1Fork, &v1Out)
	rawV1Msgs, _ := json.Marshal(v1Out.Session["messages"])
	if !strings.Contains(string(rawV1Msgs), "v1 reply") || !strings.Contains(string(rawV1Msgs), "worktree-fork-handoff") {
		t.Fatalf("expected v1 messages + handoff in fork, got %s", string(rawV1Msgs))
	}

	// 7. Forking a cwdMissing session into Main succeeds cleanly (with copy rejected as 400).
	svcsDead, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{CWD: cleanOut.Worktree.Path, AgentDir: agentDir})
	if err != nil {
		t.Fatal(err)
	}
	smDead, err := coding.SessionManagerFor(svcsDead, coding.SessionStartOptions{})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = smDead.AppendMessage(agent.AgentMessage{User: &agent.UserMessage{Role: agent.RoleUser, Content: ai.UserText("before removal"), Timestamp: time.Now().UnixMilli()}})
	deadID := smDead.ID()
	svcsDead.Close()

	_ = doReq(t, http.MethodDelete, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]any{"path": cleanOut.Worktree.Path, "force": true}).Body.Close()

	copyDead := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+deadID+"/fork", "tok", map[string]any{
		"createWorktree":  map[string]any{"workspaceId": ws.ID, "branch": "feat/nope"},
		"uncommittedMode": "copy",
	})
	if copyDead.StatusCode != http.StatusBadRequest {
		t.Fatalf("copy fork on cwdMissing = %d, want 400", copyDead.StatusCode)
	}
	_ = copyDead.Body.Close()

	reviveResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+deadID+"/fork", "tok", map[string]any{
		"cwd": repo,
	})
	if reviveResp.StatusCode != http.StatusCreated {
		raw, _ := io.ReadAll(reviveResp.Body)
		_ = reviveResp.Body.Close()
		t.Fatalf("fork cwdMissing into main = %d: %s", reviveResp.StatusCode, string(raw))
	}
	var reviveOut struct {
		Session map[string]any `json:"session"`
	}
	decodeJSON(t, reviveResp, &reviveOut)
	if reviveOut.Session["readOnly"] != false || reviveOut.Session["cwdMissing"] != false || !pathsEqual(reviveOut.Session["cwd"].(string), repo) {
		t.Fatalf("unexpected revived session detail: %+v", reviveOut.Session)
	}
	rawReviveMsgs, _ := json.Marshal(reviveOut.Session["messages"])
	if !strings.Contains(string(rawReviveMsgs), `"sourceBranch":"deleted"`) {
		t.Fatalf("expected sourceBranch=deleted in handoff details, got %s", string(rawReviveMsgs))
	}
}

func mustJSONBytes(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// Regression test for BUG 1: POST /api/sessions/{id}/fork on a persisted session that has not
// yet been opened/hydrated in SessionHub must succeed instead of rejecting with 409 "still hydrating".
func TestForkUnopenedPersistedSessionDoesNot409(t *testing.T) {
	base := t.TempDir()
	agentDir := filepath.Join(base, ".micropi", "agent")
	statePath := filepath.Join(base, ".micropi", "app", "state.json")
	repo := initTestGitRepo(t, true)

	svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{
		CWD:      repo,
		AgentDir: agentDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	sm, err := coding.SessionManagerFor(svcs, coding.SessionStartOptions{})
	if err != nil {
		svcs.Close()
		t.Fatal(err)
	}
	_, _ = sm.AppendMessage(agent.AgentMessage{
		User: &agent.UserMessage{Role: agent.RoleUser, Content: ai.UserText("persisted prompt"), Timestamp: time.Now().UnixMilli()},
	})
	sessID := sm.ID()
	svcs.Close()

	_, ts := newTestServer(t, Options{AgentDir: agentDir, StatePath: statePath, Token: "tok"})
	wsResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]any{"path": repo})
	if wsResp.StatusCode != http.StatusCreated {
		t.Fatalf("add workspace = %d", wsResp.StatusCode)
	}
	var ws Workspace
	decodeJSON(t, wsResp, &ws)

	forkResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+sessID+"/fork", "tok", map[string]any{
		"createWorktree": map[string]any{"workspaceId": ws.ID, "branch": "feat/unopened-fork"},
	})
	if forkResp.StatusCode != http.StatusCreated {
		raw, _ := io.ReadAll(forkResp.Body)
		_ = forkResp.Body.Close()
		t.Fatalf("POST /api/sessions/%s/fork on unopened persisted session = %d, want 201: %s", sessID, forkResp.StatusCode, string(raw))
	}
	_ = forkResp.Body.Close()
}

// Regression test for BUG 2: concurrent worktree create/delete operations on the same workspace
// must be serialized so Git's internal .git/worktrees/* scan does not fail with ENOENT on commondir.
func TestConcurrentWorktreeCreateAndDeleteSameWorkspace(t *testing.T) {
	base := t.TempDir()
	agentDir := filepath.Join(base, ".micropi", "agent")
	statePath := filepath.Join(base, ".micropi", "app", "state.json")
	repo := initTestGitRepo(t, true)

	_, ts := newTestServer(t, Options{AgentDir: agentDir, StatePath: statePath, Token: "tok"})
	wsResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]any{"path": repo})
	if wsResp.StatusCode != http.StatusCreated {
		t.Fatalf("add workspace = %d", wsResp.StatusCode)
	}
	var ws Workspace
	decodeJSON(t, wsResp, &ws)

	const workers = 6
	var wg sync.WaitGroup
	errCh := make(chan string, workers*3)
	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			cResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]any{
				"branch": fmt.Sprintf("feat/conc-%d", idx),
			})
			if cResp.StatusCode != http.StatusCreated {
				raw, _ := io.ReadAll(cResp.Body)
				_ = cResp.Body.Close()
				errCh <- fmt.Sprintf("create %d = %d: %s", idx, cResp.StatusCode, string(raw))
				return
			}
			var wt WorktreeLink
			_ = json.NewDecoder(cResp.Body).Decode(&wt)
			_ = cResp.Body.Close()

			// Also exercise concurrent refresh=1 reads during mutations.
			rResp := doReq(t, http.MethodGet, ts.URL+"/api/workspaces?refresh=1", "tok", nil)
			if rResp.StatusCode != http.StatusOK {
				raw, _ := io.ReadAll(rResp.Body)
				_ = rResp.Body.Close()
				errCh <- fmt.Sprintf("list %d = %d: %s", idx, rResp.StatusCode, string(raw))
			} else {
				_ = rResp.Body.Close()
			}

			dResp := doReq(t, http.MethodDelete, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]any{
				"path":         wt.Path,
				"force":        true,
				"deleteBranch": true,
			})
			if dResp.StatusCode != http.StatusOK {
				raw, _ := io.ReadAll(dResp.Body)
				_ = dResp.Body.Close()
				errCh <- fmt.Sprintf("delete %d = %d: %s", idx, dResp.StatusCode, string(raw))
				return
			}
			_ = dResp.Body.Close()
		}(i)
	}
	wg.Wait()
	close(errCh)

	var errs []string
	for e := range errCh {
		errs = append(errs, e)
	}
	if len(errs) > 0 {
		t.Fatalf("concurrent worktree operations failed:\n%s", strings.Join(errs, "\n"))
	}
}

// Regression test for BUG 3: GET /api/sessions?cwd=<symlink> must match persisted sessions
// created with the canonical path (e.g., /home vs /var/home) even when not active in SessionHub.
func TestSessionsListCWDFilterMatchesSymlinkedPersistedSession(t *testing.T) {
	base := t.TempDir()
	agentDir := filepath.Join(base, ".micropi", "agent")
	statePath := filepath.Join(base, ".micropi", "app", "state.json")

	realHome := filepath.Join(base, "var", "home", "alice")
	linkHome := filepath.Join(base, "home", "alice")
	_ = os.MkdirAll(realHome, 0o755)
	_ = os.MkdirAll(filepath.Dir(linkHome), 0o755)
	if err := os.Symlink(realHome, linkHome); err != nil {
		t.Fatal(err)
	}

	realRepo := filepath.Join(realHome, "project")
	linkRepo := filepath.Join(linkHome, "project")
	_ = os.MkdirAll(realRepo, 0o755)
	runTestGit(t, realRepo, "init", "-b", "main")
	runTestGit(t, realRepo, "config", "user.name", "Test")
	runTestGit(t, realRepo, "config", "user.email", "test@example.com")
	_ = os.WriteFile(filepath.Join(realRepo, "a.txt"), []byte("a\n"), 0o644)
	runTestGit(t, realRepo, "add", "a.txt")
	runTestGit(t, realRepo, "commit", "-m", "init")

	svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{
		CWD:      realRepo,
		AgentDir: agentDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	sm, err := coding.SessionManagerFor(svcs, coding.SessionStartOptions{})
	if err != nil {
		svcs.Close()
		t.Fatal(err)
	}
	_, _ = sm.AppendMessage(agent.AgentMessage{
		User: &agent.UserMessage{Role: agent.RoleUser, Content: ai.UserText("hello"), Timestamp: time.Now().UnixMilli()},
	})
	sessID := sm.ID()
	svcs.Close()

	_, ts := newTestServer(t, Options{AgentDir: agentDir, StatePath: statePath, Token: "tok"})
	resp := doReq(t, http.MethodGet, ts.URL+"/api/sessions?cwd="+url.QueryEscape(linkRepo), "tok", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/sessions?cwd=... = %d", resp.StatusCode)
	}
	var out struct {
		Sessions []SessionSummary `json:"sessions"`
	}
	decodeJSON(t, resp, &out)
	found := false
	for _, s := range out.Sessions {
		if s.ID == sessID {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected persisted session %q when filtering by symlinked cwd %q, got %+v", sessID, linkRepo, out.Sessions)
	}
}

// Regression test for BUG 4: POST /api/workspaces/{id}/git/merge with empty targetBranch when
// the main repository is in detached HEAD state must reject with 400 rather than merging onto HEAD.
func TestGitMergeRejectsDetachedHeadTargetBranch(t *testing.T) {
	base := t.TempDir()
	agentDir := filepath.Join(base, ".micropi", "agent")
	statePath := filepath.Join(base, ".micropi", "app", "state.json")
	repo := initTestGitRepo(t, true)

	_, ts := newTestServer(t, Options{AgentDir: agentDir, StatePath: statePath, Token: "tok"})
	wsResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]any{"path": repo})
	var ws Workspace
	decodeJSON(t, wsResp, &ws)

	wtResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]any{
		"branch": "feat/merge-src",
	})
	var wt WorktreeLink
	decodeJSON(t, wtResp, &wt)

	_ = os.WriteFile(filepath.Join(wt.Path, "feat.txt"), []byte("feat\n"), 0o644)
	runTestGit(t, wt.Path, "add", "feat.txt")
	runTestGit(t, wt.Path, "commit", "-m", "feat commit")

	runTestGit(t, repo, "checkout", "--detach", "HEAD")

	mergeResp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/git/merge", "tok", map[string]any{
		"worktreePath": wt.Path,
	})
	raw, _ := io.ReadAll(mergeResp.Body)
	_ = mergeResp.Body.Close()
	if mergeResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("merge into detached HEAD target = %d, want 400: %s", mergeResp.StatusCode, string(raw))
	}
}

// Regression test for BUG 5: rapid/concurrent blank-branch worktree creations within the same
// second must disambiguate branch names cleanly instead of failing on ref collision.
func TestBlankBranchWorktreeCreateAndForkDisambiguates(t *testing.T) {
	base := t.TempDir()
	agentDir := filepath.Join(base, ".micropi", "agent")
	statePath := filepath.Join(base, ".micropi", "app", "state.json")
	repo := initTestGitRepo(t, true)

	_, ts := newTestServer(t, Options{AgentDir: agentDir, StatePath: statePath, Token: "tok"})
	var ws Workspace
	decodeJSON(t, doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]any{"path": repo}), &ws)

	const count = 3
	var wg sync.WaitGroup
	branches := make(chan string, count)
	errCh := make(chan string, count)
	for range count {
		wg.Add(1)
		go func() {
			defer wg.Done()
			resp := doReq(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/worktrees", "tok", map[string]any{"branch": ""})
			if resp.StatusCode != http.StatusCreated {
				raw, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				errCh <- fmt.Sprintf("create blank = %d: %s", resp.StatusCode, string(raw))
				return
			}
			var wt WorktreeLink
			_ = json.NewDecoder(resp.Body).Decode(&wt)
			_ = resp.Body.Close()
			branches <- wt.Branch
		}()
	}
	wg.Wait()
	close(branches)
	close(errCh)

	for e := range errCh {
		t.Fatal(e)
	}
	seen := map[string]bool{}
	for b := range branches {
		if !strings.HasPrefix(b, "wt/") {
			t.Fatalf("expected generated wt/* branch, got %q", b)
		}
		if seen[b] {
			t.Fatalf("duplicate generated branch %q", b)
		}
		seen[b] = true
	}
	if len(seen) != count {
		t.Fatalf("expected %d unique branches, got %d", count, len(seen))
	}

	// Also verify blank branch in fork disambiguates against existing branch.
	var sess struct {
		ID string `json:"id"`
	}
	decodeJSON(t, doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]string{"cwd": repo}), &sess)
	for i := range 2 {
		fResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+sess.ID+"/fork", "tok", map[string]any{
			"createWorktree": map[string]any{"workspaceId": ws.ID, "branch": ""},
		})
		if fResp.StatusCode != http.StatusCreated {
			raw, _ := io.ReadAll(fResp.Body)
			_ = fResp.Body.Close()
			t.Fatalf("fork #%d with blank branch = %d: %s", i, fResp.StatusCode, string(raw))
		}
		_ = fResp.Body.Close()
	}
}

// TestSessionForkAgentWireContextAndToolExecution verifies end-to-end against a mock
// OpenAI-compatible LLM server what the agent actually receives over the wire after
// POST /api/sessions/{id}/fork:
//  1. Updated system prompt section carries the new worktree CWD and branch (not stale Main).
//  2. Enriched worktree-fork-handoff notice explains old->new CWD/branch, copied-changes state,
//     fresh shell state, and warns against editing files under the previous checkout.
//  3. Real bash tool execution inside the forked session runs in the new worktree CWD, on the
//     new branch, and sees copied uncommitted files while Main remains untouched.
func TestSessionForkAgentWireContextAndToolExecution(t *testing.T) {
	base := t.TempDir()
	agentDir := filepath.Join(base, ".micropi", "agent")
	statePath := filepath.Join(base, ".micropi", "app", "state.json")
	if err := os.MkdirAll(agentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	repo := initTestGitRepo(t, true)
	if err := os.WriteFile(filepath.Join(repo, "notes.txt"), []byte("copied-uncommitted-payload\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	type wireReq struct {
		Messages []json.RawMessage `json:"messages"`
	}
	var (
		mu       sync.Mutex
		captured []wireReq
		callNum  int
	)
	mockLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			http.NotFound(w, r)
			return
		}
		var req wireReq
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		mu.Lock()
		callNum++
		n := callNum
		captured = append(captured, req)
		mu.Unlock()

		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		writeChunk := func(payload string) {
			_, _ = fmt.Fprintf(w, "data: %s\n\n", payload)
			if flusher != nil {
				flusher.Flush()
			}
		}

		switch n {
		case 1:
			// Turn 1 in Main repo.
			writeChunk(`{"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Planned on main."},"finish_reason":null}]}`)
			writeChunk(`{"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`)
		case 2:
			// Turn 2a in forked worktree: invoke bash to inspect pwd, branch, and copied file.
			writeChunk(`{"id":"c2","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_wt_check","type":"function","function":{"name":"bash","arguments":"{\"command\":\"pwd && git branch --show-current && cat notes.txt\"}"}}]},"finish_reason":null}]}`)
			writeChunk(`{"id":"c2","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`)
		default:
			// Turn 2b after tool result.
			writeChunk(`{"id":"c3","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Verified in new worktree."},"finish_reason":null}]}`)
			writeChunk(`{"id":"c3","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`)
		}
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	}))
	defer mockLLM.Close()

	modelsJSON := fmt.Sprintf(`{
  "providers": {
    "mocklocal": {
      "baseUrl": %q,
      "api": "openai-completions",
      "apiKey": "mock-key",
      "models": [
        {"id": "mock-coder", "name": "Mock Coder", "reasoning": false, "contextWindow": 128000, "maxTokens": 4096}
      ]
    }
  }
}`, mockLLM.URL+"/v1")
	if err := os.WriteFile(filepath.Join(agentDir, "models.json"), []byte(modelsJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	srv, ts := newTestServer(t, Options{AgentDir: agentDir, StatePath: statePath, Token: "tok"})
	var ws Workspace
	decodeJSON(t, doReq(t, http.MethodPost, ts.URL+"/api/workspaces", "tok", map[string]any{"path": repo}), &ws)

	// 1. Create session in Main with mocklocal/mock-coder and run Turn 1.
	var mainSess struct {
		ID string `json:"id"`
	}
	createResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions", "tok", map[string]any{
		"cwd":      repo,
		"provider": "mocklocal",
		"modelId":  "mock-coder",
	})
	if createResp.StatusCode != http.StatusCreated {
		raw, _ := io.ReadAll(createResp.Body)
		_ = createResp.Body.Close()
		t.Fatalf("create main session = %d: %s", createResp.StatusCode, string(raw))
	}
	decodeJSON(t, createResp, &mainSess)

	mainMS, ok := srv.hub.Get(mainSess.ID)
	if !ok {
		t.Fatal("main session not in hub")
	}
	if err := mainMS.liveSession().Prompt(context.Background(), "Discuss architecture on main."); err != nil {
		t.Fatalf("main turn 1 failed: %v", err)
	}

	// 2. Fork into a new worktree with uncommittedMode="copy".
	forkResp := doReq(t, http.MethodPost, ts.URL+"/api/sessions/"+mainSess.ID+"/fork", "tok", map[string]any{
		"createWorktree":  map[string]any{"workspaceId": ws.ID, "branch": "feat/wire-fork"},
		"uncommittedMode": "copy",
	})
	if forkResp.StatusCode != http.StatusCreated {
		raw, _ := io.ReadAll(forkResp.Body)
		_ = forkResp.Body.Close()
		t.Fatalf("fork = %d: %s", forkResp.StatusCode, string(raw))
	}
	var forkOut struct {
		Session struct {
			ID  string `json:"id"`
			CWD string `json:"cwd"`
		} `json:"session"`
		Worktree *WorktreeLink `json:"worktree"`
	}
	decodeJSON(t, forkResp, &forkOut)
	if forkOut.Worktree == nil {
		t.Fatal("expected created worktree in fork response")
	}
	wtPath := canonicalPath(forkOut.Worktree.Path)

	// 3. Run Turn 2 inside the forked session (triggers bash tool call + follow-up LLM turn).
	forkMS, ok := srv.hub.Get(forkOut.Session.ID)
	if !ok {
		t.Fatal("forked session not in hub")
	}
	if err := forkMS.liveSession().Prompt(context.Background(), "Check where you are and continue."); err != nil {
		t.Fatalf("forked turn 2 failed: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(captured) < 3 {
		t.Fatalf("expected at least 3 LLM calls (main turn, fork tool call, fork final), got %d", len(captured))
	}

	// Verify Call #2 (first LLM request after fork):
	call2Bytes, _ := json.Marshal(captured[1].Messages)
	call2Str := string(call2Bytes)
	for _, want := range []string{
		wtPath,
		"feat/wire-fork",
		"Uncommitted tracked and untracked changes from the source checkout were copied into this worktree",
		"do not modify files in " + canonicalPath(repo),
		"fresh shell state",
		"Planned on main.",
		"Check where you are and continue.",
	} {
		if !strings.Contains(call2Str, want) {
			t.Errorf("post-fork LLM request missing expected orientation context %q\nfull payload: %s", want, call2Str)
		}
	}

	// Verify Call #3 (after bash tool ran in forked session): tool result must show new worktree CWD, branch, and copied file!
	call3Bytes, _ := json.Marshal(captured[2].Messages)
	call3Str := string(call3Bytes)
	for _, want := range []string{
		wtPath,
		"feat/wire-fork",
		"copied-uncommitted-payload",
	} {
		if !strings.Contains(call3Str, want) {
			t.Errorf("post-tool LLM request missing expected bash tool output %q\nfull payload: %s", want, call3Str)
		}
	}
}
