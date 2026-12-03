package main

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestIsChromiumBinary(t *testing.T) {
	for _, p := range []string{
		"/usr/bin/google-chrome",
		"/usr/bin/google-chrome-stable",
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
		"/opt/brave.com/brave/brave-browser",
		"/usr/bin/vivaldi-stable",
		"/usr/bin/microsoft-edge",
	} {
		if !isChromiumBinary(p) {
			t.Fatalf("isChromiumBinary(%q) = false, want true", p)
		}
	}
	for _, p := range []string{"/usr/bin/firefox", "/usr/bin/xdg-open", "safari"} {
		if isChromiumBinary(p) {
			t.Fatalf("isChromiumBinary(%q) = true, want false", p)
		}
	}
}

func TestBuildAppURL(t *testing.T) {
	got := buildAppURL("127.0.0.1:4242", "abc+123=")
	if got != "http://127.0.0.1:4242/?token=abc%2B123%3D" {
		t.Fatalf("buildAppURL with token = %q", got)
	}
	noTok := buildAppURL("127.0.0.1:4242", "")
	if noTok != "http://127.0.0.1:4242/" {
		t.Fatalf("buildAppURL without token = %q", noTok)
	}
}

func TestProbeRunningDaemon(t *testing.T) {
	dir := t.TempDir()
	missing := filepath.Join(dir, "missing.json")
	if _, ok := probeRunningDaemon(missing); ok {
		t.Fatalf("expected missing discovery file to return ok=false")
	}

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/health" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer ts.Close()

	addr := strings.TrimPrefix(ts.URL, "http://")
	discPath := filepath.Join(dir, "daemon.json")
	if err := writeDiscovery(discPath, daemonDiscovery{
		PID:   1234,
		Addr:  addr,
		Token: "tok-probe",
	}); err != nil {
		t.Fatalf("writeDiscovery: %v", err)
	}

	got, ok := probeRunningDaemon(discPath)
	if !ok || got.Addr != addr || got.Token != "tok-probe" {
		t.Fatalf("probeRunningDaemon(healthy) = (%+v, %v)", got, ok)
	}

	ts.Close()
	if _, ok := probeRunningDaemon(discPath); ok {
		t.Fatalf("expected closed server to return ok=false")
	}
}

func TestBuildBrowserArgsFlatpakAndNative(t *testing.T) {
	if !isFlatpakAppID("com.google.Chrome") || isFlatpakAppID("/usr/bin/google-chrome") || isFlatpakAppID("chromium") {
		t.Fatalf("isFlatpakAppID classification mismatch")
	}
	fpArgs := buildBrowserArgs(
		browserLaunch{bin: "/usr/bin/flatpak", flatpakAppID: "com.google.Chrome", isChromium: true},
		"http://127.0.0.1:4242/?token=abc",
		"/tmp/upi-profile",
	)
	joined := strings.Join(fpArgs, " ")
	for _, want := range []string{
		"run --filesystem=/tmp/upi-profile com.google.Chrome",
		"--app=http://127.0.0.1:4242/?token=abc",
		"--user-data-dir=/tmp/upi-profile",
		"--class=microPi",
		"--name=microPi",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("flatpak args %q missing %q", joined, want)
		}
	}

	nativeArgs := buildBrowserArgs(
		browserLaunch{bin: "/usr/bin/chromium", isChromium: true},
		"http://127.0.0.1:4242/",
		"/tmp/upi-profile",
	)
	if nativeArgs[0] != "--app=http://127.0.0.1:4242/" {
		t.Fatalf("unexpected native args: %v", nativeArgs)
	}
}
