package daemon

import (
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Code000-211/microPi-Desktop/internal/memoryhost"
)

func doAuthJSON(t *testing.T, method, url, token string, body any) (*http.Response, []byte) {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode body: %v", err)
		}
	}
	req, err := http.NewRequest(method, url, &buf)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer func() { _ = resp.Body.Close() }()
	var raw bytes.Buffer
	_, _ = raw.ReadFrom(resp.Body)
	return resp, raw.Bytes()
}

func TestDaemonMemoryEndpointsAndIngest(t *testing.T) {
	t.Setenv("MICROPI_MEMORY", "")
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	_, ts := newTestServer(t, Options{Token: "mem-tok"})

	wsDir := t.TempDir()
	docPath := filepath.Join(wsDir, "infra.md")
	if err := os.WriteFile(docPath, []byte("# Infra\n- Build host is devbox-eu\n"), 0o600); err != nil {
		t.Fatalf("write infra.md: %v", err)
	}

	// Register workspace.
	resp, raw := doAuthJSON(t, http.MethodPost, ts.URL+"/api/workspaces", "mem-tok", map[string]string{
		"path": wsDir,
		"name": "test-ws",
	})
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		t.Fatalf("add workspace status=%d body=%s", resp.StatusCode, string(raw))
	}
	var ws struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &ws); err != nil || ws.ID == "" {
		t.Fatalf("decode workspace: err=%v body=%s", err, string(raw))
	}

	// 1. Opt-in default is disabled.
	resp, raw = doAuthJSON(t, http.MethodGet, ts.URL+"/api/workspaces/"+ws.ID+"/memory", "mem-tok", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET memory status=%d body=%s", resp.StatusCode, string(raw))
	}
	var snap memoryhost.HostSnapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		t.Fatalf("unmarshal snapshot: %v", err)
	}
	if snap.Enabled {
		t.Fatalf("expected memory disabled by default (opt-in)")
	}

	// 2. PATCH settings enables memory and updates reviewIntervalDays.
	resp, raw = doAuthJSON(t, http.MethodPatch, ts.URL+"/api/memory/settings", "mem-tok", map[string]any{
		"enabled":            true,
		"reviewIntervalDays": 45,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH settings status=%d body=%s", resp.StatusCode, string(raw))
	}
	var settings memoryhost.HostSettings
	if err := json.Unmarshal(raw, &settings); err != nil {
		t.Fatalf("unmarshal settings: %v", err)
	}
	if !settings.Enabled || settings.ReviewIntervalDays != 45 {
		t.Fatalf("unexpected settings: %+v", settings)
	}

	// 3. Seed a verified memory via HostAddHuman, confirm it appears in snapshot, edit, then retract.
	memID, err := memoryhost.HostAddHuman(t.Context(), wsDir, memoryhost.HostAddInput{
		Target:       "system",
		Kind:         "fact",
		Subject:      "github-tokens",
		Predicate:    "location",
		Value:        "~/.config/gh/hosts.yml",
		EvidenceBody: "operator note",
	})
	if err != nil {
		t.Fatalf("HostAddHuman: %v", err)
	}

	resp, raw = doAuthJSON(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/memory/"+memID+"/edit", "mem-tok", map[string]string{
		"value":  "pass github/pat",
		"reason": "migrated",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("edit status=%d body=%s", resp.StatusCode, string(raw))
	}
	if !strings.Contains(string(raw), "pass github/pat") {
		t.Fatalf("edited value missing in response: %s", string(raw))
	}

	resp, raw = doAuthJSON(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/memory/"+memID+"/retract", "mem-tok", map[string]string{
		"reason": "no longer valid",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("retract status=%d body=%s", resp.StatusCode, string(raw))
	}
	if err := json.Unmarshal(raw, &snap); err != nil {
		t.Fatalf("unmarshal after retract: %v", err)
	}
	if len(snap.Verified) != 0 || len(snap.Tombstones) != 1 {
		t.Fatalf("expected 0 verified and 1 tombstone after retract, got verified=%d tombstones=%d", len(snap.Verified), len(snap.Tombstones))
	}

	// 4. Document ingestion reads workspace file and rejects path traversal.
	resp, raw = doAuthJSON(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/memory/ingest", "mem-tok", map[string]string{
		"mode":     "document",
		"target":   "project",
		"filePath": "infra.md",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "devbox-eu") {
		t.Fatalf("ingest doc failed: status=%d body=%s", resp.StatusCode, string(raw))
	}

	resp, _ = doAuthJSON(t, http.MethodPost, ts.URL+"/api/workspaces/"+ws.ID+"/memory/ingest", "mem-tok", map[string]string{
		"mode":     "document",
		"target":   "project",
		"filePath": "../../etc/passwd",
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on path traversal, got %d", resp.StatusCode)
	}
}
