package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/Code000-211/microPi-Desktop/internal/daemon"
)

func TestRunUpdateCommand(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("self-update CLI test runs on Linux")
	}
	origVersion := daemon.DesktopVersion
	t.Cleanup(func() { daemon.DesktopVersion = origVersion })
	daemon.DesktopVersion = "v0.3.3"

	newBin := []byte("#!/bin/sh\necho upi-daemon-v0.3.4\n")
	sum := sha256.Sum256(newBin)
	sumHex := hex.EncodeToString(sum[:])
	assetName := fmt.Sprintf("upi-daemon-%s-%s", runtime.GOOS, runtime.GOARCH)

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": "v0.3.4",
				"html_url": "https://github.com/Code000-211/microPi-Desktop/releases/tag/v0.3.4",
				"body":     "Bug fixes",
				"assets": []map[string]any{
					{"name": assetName, "browser_download_url": srv.URL + "/download/" + assetName},
					{"name": "SHA256SUMS", "browser_download_url": srv.URL + "/download/SHA256SUMS"},
				},
			})
		case "/download/SHA256SUMS":
			_, _ = fmt.Fprintf(w, "%s  %s\n", sumHex, assetName)
		case "/download/" + assetName:
			_, _ = w.Write(newBin)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	exePath := filepath.Join(t.TempDir(), "upi-daemon")
	if err := os.WriteFile(exePath, []byte("old-binary"), 0o755); err != nil {
		t.Fatalf("write fake binary: %v", err)
	}
	opts := daemon.SelfUpdateOptions{APIBase: srv.URL, ExePath: exePath}

	// --check reports update without replacing the binary.
	var out, errBuf bytes.Buffer
	if code := runUpdateCommand([]string{"--check"}, &out, &errBuf, opts); code != 0 {
		t.Fatalf("--check exit=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "Update available: v0.3.3 -> v0.3.4") {
		t.Fatalf("--check stdout = %q", out.String())
	}
	got, _ := os.ReadFile(exePath)
	if string(got) != "old-binary" {
		t.Fatalf("--check modified binary")
	}

	// Default update replaces the binary atomically.
	out.Reset()
	errBuf.Reset()
	if code := runUpdateCommand(nil, &out, &errBuf, opts); code != 0 {
		t.Fatalf("update exit=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "Updated upi-daemon (v0.3.3 -> v0.3.4)") {
		t.Fatalf("update stdout = %q", out.String())
	}
	got, _ = os.ReadFile(exePath)
	if !bytes.Equal(got, newBin) {
		t.Fatalf("binary content = %q, want %q", string(got), string(newBin))
	}

	// Already on latest version skips without --force.
	daemon.DesktopVersion = "v0.3.4"
	out.Reset()
	errBuf.Reset()
	if code := runUpdateCommand(nil, &out, &errBuf, opts); code != 0 {
		t.Fatalf("up-to-date exit=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "already up to date (v0.3.4)") {
		t.Fatalf("up-to-date stdout = %q", out.String())
	}
}
