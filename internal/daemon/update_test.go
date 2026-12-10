package daemon

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestAppUpdateCheckAndApply(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("in-place desktop self-update is Linux-only")
	}

	origVersion := DesktopVersion
	DesktopVersion = "v0.3.1"
	t.Cleanup(func() { DesktopVersion = origVersion })

	binName := fmt.Sprintf("upi-daemon-%s-%s", runtime.GOOS, runtime.GOARCH)
	newPayload := []byte("#!/bin/sh\necho updated-v0.3.2\n")
	newSum := sha256.Sum256(newPayload)
	sumHex := hex.EncodeToString(newSum[:])
	badChecksum := false

	var relSrv *httptest.Server
	relSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": "v0.3.2",
				"html_url": "https://github.com/Code000-211/microPi-Desktop/releases/tag/v0.3.2",
				"body":     "Added in-app self-update button.",
				"draft":    false,
				"assets": []map[string]string{
					{"name": binName, "browser_download_url": relSrv.URL + "/download/" + binName},
					{"name": "SHA256SUMS", "browser_download_url": relSrv.URL + "/download/SHA256SUMS"},
				},
			})
		case "/download/SHA256SUMS":
			digest := sumHex
			if badChecksum {
				digest = "0000000000000000000000000000000000000000000000000000000000000000"
			}
			_, _ = fmt.Fprintf(w, "%s  %s\n", digest, binName)
		case "/download/" + binName:
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write(newPayload)
		default:
			http.NotFound(w, r)
		}
	}))
	defer relSrv.Close()

	exeDir := t.TempDir()
	fakeExe := filepath.Join(exeDir, "upi-daemon")
	if err := os.WriteFile(fakeExe, []byte("#!/bin/sh\necho old-v0.3.1\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	srv, err := NewServer(Options{
		AgentDir:      t.TempDir(),
		StatePath:     filepath.Join(t.TempDir(), "state.json"),
		Token:         "test-token",
		UpdateAPIBase: relSrv.URL,
		UpdateExePath: fakeExe,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	doReq := func(method, path string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, nil)
		req.Header.Set("Authorization", "Bearer test-token")
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec
	}

	// 1. GET /api/info includes desktopVersion.
	rec := doReq(http.MethodGet, "/api/info")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/info status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var info map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	if info["desktopVersion"] != "v0.3.1" {
		t.Fatalf("desktopVersion = %v, want v0.3.1", info["desktopVersion"])
	}

	// 2. GET /api/app/update detects v0.3.2 as newer and writable.
	rec = doReq(http.MethodGet, "/api/app/update")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/app/update status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var status AppUpdateStatus
	if err := json.Unmarshal(rec.Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	if !status.UpdateAvailable || !status.CanUpdate || status.LatestVersion != "v0.3.2" || status.RestartRequired {
		t.Fatalf("unexpected update status: %+v", status)
	}

	// 3. Checksum mismatch must fail and leave binary untouched.
	badChecksum = true
	rec = doReq(http.MethodPost, "/api/app/update")
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 on checksum mismatch, got %d (%s)", rec.Code, rec.Body.String())
	}
	gotBytes, _ := os.ReadFile(fakeExe)
	if string(gotBytes) != "#!/bin/sh\necho old-v0.3.1\n" {
		t.Fatalf("binary modified on checksum mismatch: %q", string(gotBytes))
	}

	// 4. Valid POST /api/app/update replaces binary atomically with mode 0755.
	badChecksum = false
	rec = doReq(http.MethodPost, "/api/app/update")
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/app/update status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var applyRes AppUpdateApplyResult
	if err := json.Unmarshal(rec.Body.Bytes(), &applyRes); err != nil {
		t.Fatal(err)
	}
	if !applyRes.OK || !applyRes.RestartRequired || applyRes.InstalledVersion != "v0.3.2" {
		t.Fatalf("unexpected apply result: %+v", applyRes)
	}
	gotBytes, err = os.ReadFile(fakeExe)
	if err != nil {
		t.Fatal(err)
	}
	if string(gotBytes) != string(newPayload) {
		t.Fatalf("replaced binary = %q, want %q", string(gotBytes), string(newPayload))
	}
	fi, err := os.Stat(fakeExe)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o755 {
		t.Fatalf("replaced binary mode = %o, want 755", fi.Mode().Perm())
	}

	// 5. Subsequent GET /api/app/update reports restartRequired=true and updateAvailable=false.
	rec = doReq(http.MethodGet, "/api/app/update?force=1")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/app/update after apply status = %d", rec.Code)
	}
	var after AppUpdateStatus
	if err := json.Unmarshal(rec.Body.Bytes(), &after); err != nil {
		t.Fatal(err)
	}
	if !after.RestartRequired || after.InstalledVersion != "v0.3.2" || after.UpdateAvailable {
		t.Fatalf("unexpected post-apply status: %+v", after)
	}
}

func TestIsNewerDesktopVersion(t *testing.T) {
	cases := []struct {
		latest, current string
		want            bool
	}{
		{"v0.3.2", "v0.3.1", true},
		{"v0.3.1", "v0.3.1", false},
		{"v0.3.0", "v0.3.1", false},
		{"v1.0.0", "v0.9.9", true},
		{"v0.3.2", "v0.3.2-beta.1", true},
		{"v0.3.2-beta.1", "v0.3.2", false},
		{"v0.3.2", "dev", false},
	}
	for _, tc := range cases {
		if got := isNewerDesktopVersion(tc.latest, tc.current); got != tc.want {
			t.Errorf("isNewerDesktopVersion(%q, %q) = %v, want %v", tc.latest, tc.current, got, tc.want)
		}
	}
}
